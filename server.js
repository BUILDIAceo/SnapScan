import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const DB = path.join(__dirname, 'usage.json');
const SECRET = process.env.SESSION_SECRET || 'dev-only-change-me';
const FREE_SCANS = 3, FREE_COACH = 5;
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
    if (event.type === 'checkout.session.completed' && obj.mode === 'subscription' && obj.client_reference_id) {
      const subs = await readSubs();
      subs[obj.client_reference_id] = {
        ...subs[obj.client_reference_id],
        plan: obj.metadata?.plan,
        status: 'active',
        customer: obj.customer,
        subscription: obj.subscription,
        updated: new Date().toISOString()
      };
      await writeSubs(subs);
    } else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const status = event.type.endsWith('deleted') ? 'canceled' : obj.status;
      const subs = await readSubs();
      const id = Object.keys(subs).find(k => subs[k].subscription === obj.id);
      if (id) {
        subs[id] = { ...subs[id], status, updated: new Date().toISOString() };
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
    if (!stripe) return res.status(503).json({ error: 'Stripe is not configured.' });
    const id = signedId(req, res);
    const sub = (await readSubs())[id];
    if (!sub?.customer) return res.status(404).json({ error: 'No subscription found for this browser.' });
    const domain = (process.env.DOMAIN || `http://localhost:${PORT}`).replace(/\/$/, '');
    const session = await stripe.billingPortal.sessions.create({ customer: sub.customer, return_url: domain });
    return res.json({ url: session.url });
  } catch (error) {
    console.error('Portal error:', error);
    return res.status(500).json({ error: 'Could not open the billing portal.' });
  }
});

app.use(express.json({ limit: '12mb' }));
app.use('/api/', rateLimit({ windowMs: 60_000, limit: 40, standardHeaders: true, legacyHeaders: false }));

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
function usageFor(user,plus=false){return {date:user.day,scans:user.scans,coach:user.coach,visioPlus:plus,scanLimit:plus?null:FREE_SCANS,coachLimit:plus?null:FREE_COACH};}

// Subscriptions are stored only from verified Stripe webhooks, keyed by the signed visitor id.
const SUBS = path.join(__dirname, 'subscriptions.json');
async function readSubs(){ try{return JSON.parse(await fs.readFile(SUBS,'utf8'));}catch{return {};} }
async function writeSubs(subs){ await fs.writeFile(SUBS, JSON.stringify(subs, null, 2)); }
async function entitlement(id){
  const sub=(await readSubs())[id];
  return sub && ['active','trialing'].includes(sub.status) ? sub.plan : null;
}

// Stripe Hosted Checkout for recurring Visio plans. Price IDs and secret key stay server-side.
app.post('/api/create-checkout-session', async (req, res) => {
  try {
    if (!stripe) return res.status(503).json({ error: 'Stripe is not configured. Add STRIPE_SECRET_KEY to the server environment.' });
    const plan = req.body?.plan;
    const priceByPlan = {
      plus: process.env.STRIPE_PRICE_PLUS,
      deluxe: process.env.STRIPE_PRICE_DELUXE
    };
    if (!Object.prototype.hasOwnProperty.call(priceByPlan, plan)) {
      return res.status(400).json({ error: 'Choose a valid Visio subscription plan.' });
    }
    const price = priceByPlan[plan];
    if (!price || !price.startsWith('price_')) {
      return res.status(503).json({ error: `The Stripe Price ID for Visio ${plan} is not configured.` });
    }
    const domain = (process.env.DOMAIN || `http://localhost:${PORT}`).replace(/\/$/, '');
    const session = await stripe.checkout.sessions.create({
      ui_mode: 'hosted_page',
      mode: 'subscription',
      client_reference_id: signedId(req, res),
      metadata: { plan },
      subscription_data: { metadata: { plan } },
      billing_address_collection: 'auto',
      phone_number_collection: { enabled: false },
      automatic_tax: { enabled: false },
      allow_promotion_codes: false,
      payment_method_collection: 'always',
      submit_type: 'auto',
      integration_identifier: 'hosted_web_0004',
      origin_context: 'web',
      success_url: `${domain}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${domain}/?checkout=cancelled`,
      line_items: [{ price, quantity: 1 }]
    });
    return res.json({ url: session.url });
  } catch (error) {
    console.error('Stripe Checkout error:', error);
    return res.status(500).json({ error: 'Could not create the Stripe Checkout session.' });
  }
});

app.get('/api/status', async(req,res)=>{
  const id=signedId(req,res), db=await readDB(), u=db[id];
  const today=dayKey(); const user=u?.day===today?u:{day:today,scans:0,coach:0};
  const plan=await entitlement(id), plus=!!plan;
  res.json({ok:true,plan,usage:usageFor(user,plus),providers:{gemini:!!process.env.GEMINI_API_KEY,openai:!!process.env.OPENAI_API_KEY}});
});

app.post('/api/scan', async(req,res)=>{
  try{
    const id=signedId(req,res); const payload=req.body;
    const image=payload?.contents?.[0]?.parts?.find(p=>p.inlineData?.data)?.inlineData;
    if(!image?.data) return res.status(400).json({error:'Meal image is required.'});
    const db=await readDB(), old=db[id];
    const plus=!!(await entitlement(id));
    const current=old?.day===dayKey()?old:{day:dayKey(),scans:0,coach:0};
    const enhanced=plus || current.scans<FREE_SCANS;
    if(!process.env.GEMINI_API_KEY) return res.status(503).json({error:'Server Gemini key is not configured. Add GEMINI_API_KEY to .env.'});
    // After the free enhanced allowance, keep scanning with a lighter model/config.
    const model=enhanced?'gemini-2.5-flash':'gemini-2.5-flash-lite';
    const upstream=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...payload,generationConfig:{...payload.generationConfig, ...(enhanced?{}:{maxOutputTokens:700})}})});
    const data=await upstream.json();
    if(!upstream.ok) return res.status(502).json({error:data?.error?.message||'Vision provider request failed.'});
    current.scans++; db[id]=current; await fs.writeFile(DB,JSON.stringify(db,null,2));
    res.json({result:data,usage:usageFor(current,plus),mode:enhanced?'enhanced':'classic'});
  }catch(e){console.error('scan error',e);res.status(500).json({error:'Scan failed on the server.'});}
});

app.post('/api/coach', async(req,res)=>{
  try{
    const id=signedId(req,res), {text,foodLog=[],provider='gemini'}=req.body||{};
    if(typeof text!=='string'||!text.trim()) return res.status(400).json({error:'Message is required.'});
    const db=await readDB(), old=db[id];
    const plus=!!(await entitlement(id));
    const current=old?.day===dayKey()?old:{day:dayKey(),scans:0,coach:0};
    const enhanced=plus || current.coach<FREE_COACH;
    const safeLog=Array.isArray(foodLog)?foodLog.slice(-30):[];
    const prompt=`You are Visio's supportive nutrition coach. Use the saved food log and nutrition values supplied below. Nutrition estimates are approximate. Avoid restrictive dieting, weight-loss pressure, medical diagnosis, or inventing missing values. Be age-appropriate, balanced, and practical. ${enhanced?'Give a thoughtful, personalized response.':'Give a concise, simpler response while remaining helpful.'}\nSaved nutrition log: ${JSON.stringify(safeLog)}\nUser: ${text}`;
    let reply;
    if(provider==='openai' && process.env.OPENAI_API_KEY){
      const r=await fetch('https://api.openai.com/v1/chat/completions',{method:'POST',headers:{'Content-Type':'application/json','Authorization':`Bearer ${process.env.OPENAI_API_KEY}`},body:JSON.stringify({model:enhanced?'gpt-4o-mini':'gpt-4o-mini',messages:[{role:'user',content:prompt}],max_tokens:enhanced?650:220})});
      const d=await r.json(); if(!r.ok) return res.status(502).json({error:d?.error?.message||'OpenAI request failed.'}); reply=d.choices?.[0]?.message?.content;
    } else if(process.env.GEMINI_API_KEY){
      const model=enhanced?'gemini-2.5-flash':'gemini-2.5-flash-lite';
      const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({contents:[{role:'user',parts:[{text:prompt}]}],generationConfig:{maxOutputTokens:enhanced?650:220}})});
      const d=await r.json(); if(!r.ok) return res.status(502).json({error:d?.error?.message||'Gemini request failed.'}); reply=d.candidates?.[0]?.content?.parts?.map(p=>p.text||'').join('');
    } else return res.status(503).json({error:'Add GEMINI_API_KEY or OPENAI_API_KEY to the server .env file.'});
    current.coach++; db[id]=current; await fs.writeFile(DB,JSON.stringify(db,null,2));
    res.json({reply:reply||'I could not generate a response.',usage:usageFor(current,plus),mode:enhanced?'enhanced':'classic'});
  }catch(e){console.error('coach error',e);res.status(500).json({error:'Coach request failed on the server.'});}
});

// Demo endpoint intentionally does not activate paid access. Real Visio+ requires verified Stripe checkout/webhooks.
app.get('/api/visio-plus-info',(req,res)=>res.json({available:false,message:'Visio+ billing is not configured yet.'}));
app.use(express.static(path.join(__dirname,'public')));
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
app.listen(PORT,()=>console.log(`Visio running at http://localhost:${PORT}`));
