import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';
import { Resend } from 'resend';
import { todayISO, daysBetween, computeStatus, isEmail, fmtMoney, renderTemplate, pickStep } from './lib.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;

// ---------- configuration ----------
const ADMIN_EMAILS = (env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const FREE_LIMIT = Number(env.FREE_INVOICE_LIMIT) || 5;
const FROM_EMAIL = env.FROM_EMAIL || 'onboarding@resend.dev';
const FROM_ADDRESS = (FROM_EMAIL.match(/<([^>]+)>/) || [])[1] || FROM_EMAIL;
const CHASE_COOLDOWN_MIN = 60; // min minutes between manual chases of the same invoice
const CHANNELS = ['Email', 'WhatsApp', 'Both'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
  console.warn('Warning: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing.');
}
if (!env.SUPABASE_PUBLISHABLE_KEY) console.warn('Warning: SUPABASE_PUBLISHABLE_KEY is missing, so the login page cannot work.');
if (!ADMIN_EMAILS.length) console.warn('Warning: ADMIN_EMAILS is empty, so nobody can open the Admin tab.');

const supabase = createClient(
  env.SUPABASE_URL || 'http://localhost:54321',
  env.SUPABASE_SERVICE_ROLE_KEY || 'missing-key',
  { auth: { persistSession: false, autoRefreshToken: false } }
);
const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;

// ---------- app ----------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

const allowedOrigins = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
if (allowedOrigins.length) app.use(cors({ origin: allowedOrigins }));

app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://*.supabase.co; base-uri 'none'; frame-ancestors 'none'"
  });
  next();
});

// ---------- helpers ----------
const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((err) => {
    console.error(`[${req.method} ${req.path}]`, err);
    if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });

function safeEqual(a = '', b = '') {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isAdmin = (user) => ADMIN_EMAILS.includes(String(user.email || '').toLowerCase());
const planOf = (req) => (isAdmin(req.user) ? 'pro' : req.profile.plan);
const senderNameOf = (p) => String(p.full_name || p.email.split('@')[0]).replace(/[<>"\r\n]/g, '').slice(0, 60);

async function logEvent(userId, invoiceId, channel, type, message) {
  const { error } = await supabase
    .from('chase_logs')
    .insert({ user_id: userId, invoice_id: invoiceId, channel, event_type: type, message: message.slice(0, 500) });
  if (error) console.error('log insert failed', error.message);
}

// ---------- accounts ----------
const profileCache = new Map(); // user id -> { p, at }

async function ensureProfile(user) {
  const hit = profileCache.get(user.id);
  if (hit && Date.now() - hit.at < 30000) return hit.p;

  let { data: p, error } = await supabase.from('profiles').select('*').eq('user_id', user.id).maybeSingle();
  if (error) throw error;
  if (!p) {
    const full_name = user.user_metadata?.full_name || user.user_metadata?.name || null;
    const created = await supabase
      .from('profiles')
      .upsert({ user_id: user.id, email: user.email, full_name }, { onConflict: 'user_id' })
      .select()
      .single();
    if (created.error) throw created.error;
    p = created.data;
  }

  // Give every new account its own editable copy of the default reminder sequence.
  const { count } = await supabase.from('sequence_steps').select('id', { count: 'exact', head: true }).eq('user_id', user.id);
  if (!count) {
    const { data: tpl } = await supabase.from('sequence_steps').select('*').is('user_id', null).order('step_order');
    if (tpl?.length) {
      await supabase.from('sequence_steps').upsert(
        tpl.map((t) => ({
          user_id: user.id,
          step_order: t.step_order,
          day_offset: t.day_offset,
          title: t.title,
          channel: t.channel,
          subject: t.subject,
          body: t.body,
          active: true
        })),
        { onConflict: 'user_id,step_order', ignoreDuplicates: true }
      );
    }
  }

  profileCache.set(user.id, { p, at: Date.now() });
  return p;
}

async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return res.status(401).json({ error: 'Please sign in.' });
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) return res.status(401).json({ error: 'Your session expired. Please sign in again.' });
    const user = data.user;
    if (!user.email || !user.email_confirmed_at) {
      return res.status(403).json({ error: 'Please confirm your email address first (check your inbox).' });
    }
    req.user = user;
    req.profile = await ensureProfile(user);
    next();
  } catch (err) {
    console.error('auth failed', err);
    res.status(500).json({ error: 'Could not load your account. Please try again.' });
  }
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req.user)) return res.status(403).json({ error: 'Admins only.' });
  next();
}

// ---------- sending reminders ----------
async function sendWhatsApp(toPhone, text) {
  const resp = await fetch(`https://graph.facebook.com/v20.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: toPhone.replace(/[^\d]/g, ''),
      type: 'text',
      text: { body: text }
    })
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || json.error) throw new Error(json.error?.message || `WhatsApp error ${resp.status}`);
}

// Sends a reminder and records the truth: counters/logs only say "sent" if something was really delivered.
async function dispatchReminder(inv, channel, subject, body, owner, stepTitle = 'Reminder', stepOrder = null) {
  const sender = senderNameOf(owner);
  const sent = [];
  const errors = [];
  const waReady = Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && inv.client_phone);

  if (channel === 'Email' || channel === 'Both') {
    if (!resend) {
      errors.push('Email sending is not set up on the server yet');
    } else {
      try {
        const { error } = await resend.emails.send({
          from: `${sender} via ChaseFlow <${FROM_ADDRESS}>`,
          to: inv.client_email,
          replyTo: owner.email,
          subject: subject.slice(0, 200),
          text: `${body}\n\n--\nSent on behalf of ${sender} using ChaseFlow. Reply to this email to contact ${sender} directly.`
        });
        if (error) errors.push(`Email: ${error.message || 'could not be sent'}`);
        else sent.push('Email');
      } catch (e) {
        errors.push(`Email: ${e.message}`);
      }
    }
  }

  if (channel === 'WhatsApp' || channel === 'Both') {
    if (waReady) {
      try {
        await sendWhatsApp(inv.client_phone, body);
        sent.push('WhatsApp');
      } catch (e) {
        errors.push(`WhatsApp: ${e.message}`);
      }
    } else if (channel === 'WhatsApp') {
      errors.push('WhatsApp is not set up, or this client has no phone number');
    }
  }

  const ok = sent.length > 0;
  if (ok) {
    const patch = { chases_sent: (inv.chases_sent || 0) + 1, last_chased_at: new Date().toISOString() };
    if (stepOrder != null) patch.last_step_sent = stepOrder;
    await supabase.from('invoices').update(patch).eq('id', inv.id);
    await logEvent(
      inv.user_id,
      inv.id,
      sent.join(' + '),
      'reminder_sent',
      `${stepTitle} sent by ${sent.join(' + ')} to ${inv.client_name} (${inv.invoice_number}).${errors.length ? ' Note: ' + errors.join('; ') : ''}`
    );
  } else {
    await logEvent(
      inv.user_id,
      inv.id,
      channel,
      'reminder_failed',
      `${stepTitle} was NOT delivered to ${inv.client_name} (${inv.invoice_number}): ${errors.join('; ')}`
    );
  }
  return { ok, sent, errors };
}

// ---------- the daily automatic chase ----------
let cronRunning = false;

async function runDailyChase() {
  const today = todayISO();
  const [inv, stp, prf] = await Promise.all([
    supabase.from('invoices').select('*').neq('status', 'paid').eq('auto_chase', true).limit(5000),
    supabase.from('sequence_steps').select('*').eq('active', true).not('user_id', 'is', null),
    supabase.from('profiles').select('*').limit(10000)
  ]);
  if (inv.error || stp.error || prf.error) throw inv.error || stp.error || prf.error;

  const stepsByUser = new Map();
  for (const s of stp.data) {
    if (!stepsByUser.has(s.user_id)) stepsByUser.set(s.user_id, []);
    stepsByUser.get(s.user_id).push(s);
  }
  const profileById = new Map(prf.data.map((p) => [p.user_id, p]));

  let sent = 0;
  let failed = 0;
  for (const invoice of inv.data) {
    try {
      const owner = profileById.get(invoice.user_id);
      if (!owner) continue;
      const overdue = daysBetween(invoice.due_date, today);
      if (overdue > 0 && invoice.status !== 'overdue') {
        await supabase.from('invoices').update({ status: 'overdue' }).eq('id', invoice.id);
      }
      const step = pickStep(stepsByUser.get(invoice.user_id) || [], overdue, invoice.last_step_sent || 0);
      if (!step) continue;
      const name = senderNameOf(owner);
      const r = await dispatchReminder(
        invoice,
        step.channel,
        renderTemplate(step.subject, invoice, name),
        renderTemplate(step.body, invoice, name),
        owner,
        step.title,
        step.step_order
      );
      if (r.ok) sent++;
      else failed++;
    } catch (err) {
      failed++;
      console.error(`[CRON] failed for invoice ${invoice.id}:`, err.message);
    }
  }
  const summary = { checked: inv.data.length, sent, failed };
  console.log('[CRON] done', summary);
  return summary;
}

// ---------- public routes ----------
app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'chaseflow-backend' }));

app.get('/config.js', (_req, res) => {
  const cfg = {
    supabaseUrl: env.SUPABASE_URL || '',
    supabaseKey: env.SUPABASE_PUBLISHABLE_KEY || '',
    upgradeUrl: env.UPGRADE_URL || '',
    proPrice: env.PRO_PRICE_TEXT || '$19/month',
    freeLimit: FREE_LIMIT,
    supportEmail: env.SUPPORT_EMAIL || ADMIN_EMAILS[0] || ''
  };
  res.type('application/javascript').set('Cache-Control', 'no-store').send(`window.CHASEFLOW = ${JSON.stringify(cfg)};`);
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// ---------- signed-in user routes ----------
app.get('/api/me', requireAuth, wrap(async (req, res) => {
  const { count } = await supabase
    .from('invoices')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', req.user.id)
    .neq('status', 'paid');
  res.json({
    email: req.user.email,
    name: senderNameOf(req.profile),
    plan: planOf(req),
    is_admin: isAdmin(req.user),
    free_limit: FREE_LIMIT,
    open_invoices: count || 0
  });
}));

app.get('/api/invoices', requireAuth, wrap(async (req, res) => {
  const { data, error } = await supabase
    .from('invoices')
    .select('*')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) throw error;
  const today = todayISO();
  res.json(data.map((i) => ({ ...i, status: computeStatus(i, today) })));
}));

app.post('/api/invoices', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const client_name = str(b.client_name, 120);
  const client_email = str(b.client_email, 254).toLowerCase();
  const client_phone = str(b.client_phone, 30) || null;
  const currency = (str(b.currency, 3) || 'USD').toUpperCase();
  const due_date = str(b.due_date, 10);
  const pay_link = str(b.pay_link, 500) || null;
  const amount = Math.round(Number(b.amount) * 100) / 100;

  if (!client_name) return res.status(400).json({ error: 'Client name is required.' });
  if (!isEmail(client_email)) return res.status(400).json({ error: 'Enter a valid client email address.' });
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e9) return res.status(400).json({ error: 'Enter a valid amount.' });
  if (!/^[A-Z]{3}$/.test(currency)) return res.status(400).json({ error: 'Currency must be a 3-letter code like USD.' });
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(due_date) ? new Date(`${due_date}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== due_date) {
    return res.status(400).json({ error: 'Enter a valid due date.' });
  }

  if (planOf(req) !== 'pro') {
    const { count } = await supabase
      .from('invoices')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', req.user.id)
      .neq('status', 'paid');
    if ((count || 0) >= FREE_LIMIT) {
      return res.status(402).json({
        code: 'plan_limit',
        error: `The free plan allows ${FREE_LIMIT} open invoices. Upgrade to Pro for unlimited invoices.`
      });
    }
  }

  const invoice_number = str(b.invoice_number, 40) || `INV-${Date.now().toString().slice(-6)}`;
  const status = due_date < todayISO() ? 'overdue' : 'due_soon';
  const { data, error } = await supabase
    .from('invoices')
    .insert({
      user_id: req.user.id,
      invoice_number,
      client_name,
      client_email,
      client_phone,
      amount,
      currency,
      due_date,
      status,
      auto_chase: b.auto_chase !== false,
      pay_link
    })
    .select()
    .single();
  if (error) {
    if (error.code === '23505') return res.status(409).json({ error: `You already have an invoice numbered ${invoice_number}.` });
    throw error;
  }
  await logEvent(req.user.id, data.id, 'System', 'invoice_created', `Added invoice ${data.invoice_number} for ${data.client_name} (${fmtMoney(data.amount, data.currency)}).`);
  res.status(201).json(data);
}));

const DEFAULT_SUBJECT = 'Payment reminder: invoice {{invoice_id}} ({{amount}})';
const DEFAULT_BODY =
  'Hi {{client_name}},\n\nThis is a friendly reminder that invoice {{invoice_id}} for {{amount}} is due on {{due_date}}.\n\nHow to pay: {{pay_link}}\n\nThank you,\n{{sender_name}}';

app.post('/api/invoices/:id/chase', requireAuth, wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Invoice not found' });
  const { data: inv } = await supabase.from('invoices').select('*').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  if (inv.status === 'paid') return res.status(400).json({ error: 'This invoice is already paid.' });

  if (inv.last_chased_at) {
    const waitMin = CHASE_COOLDOWN_MIN - (Date.now() - Date.parse(inv.last_chased_at)) / 60000;
    if (waitMin > 0) {
      return res.status(429).json({ error: `This client was reminded recently. You can chase again in ${Math.ceil(waitMin)} min.` });
    }
  }

  const channel = CHANNELS.includes(req.body?.channel) ? req.body.channel : 'Email';
  const name = senderNameOf(req.profile);
  const result = await dispatchReminder(
    inv,
    channel,
    renderTemplate(DEFAULT_SUBJECT, inv, name),
    renderTemplate(DEFAULT_BODY, inv, name),
    req.profile,
    'Manual reminder'
  );
  if (!result.ok) return res.status(502).json({ error: result.errors.join('; ') || 'Reminder could not be delivered.' });
  res.json({ ok: true, sent: result.sent });
}));

app.post('/api/invoices/:id/mark-paid', requireAuth, wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Invoice not found' });
  const { data, error } = await supabase
    .from('invoices')
    .update({ status: 'paid', auto_chase: false, paid_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .select()
    .maybeSingle();
  if (error) throw error;
  if (!data) return res.status(404).json({ error: 'Invoice not found' });
  await logEvent(req.user.id, data.id, 'System', 'payment_recovered', `Recovered ${fmtMoney(data.amount, data.currency)} from ${data.client_name} (${data.invoice_number}).`);
  res.json(data);
}));

app.delete('/api/invoices/:id', requireAuth, wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Invoice not found' });
  const { error } = await supabase.from('invoices').delete().eq('id', req.params.id).eq('user_id', req.user.id);
  if (error) throw error;
  res.json({ ok: true });
}));

app.get('/api/sequences', requireAuth, wrap(async (req, res) => {
  const { data, error } = await supabase.from('sequence_steps').select('*').eq('user_id', req.user.id).order('step_order');
  if (error) throw error;
  res.json(data);
}));

app.put('/api/sequences/:id', requireAuth, wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Step not found' });
  const b = req.body || {};
  const subject = str(b.subject, 200);
  const body = str(b.body, 5000);
  if (!CHANNELS.includes(b.channel)) return res.status(400).json({ error: 'Choose Email, WhatsApp or Both.' });
  if (!subject || !body) return res.status(400).json({ error: 'Subject and message cannot be empty.' });
  const { data, error } = await supabase
    .from('sequence_steps')
    .update({ channel: b.channel, subject, body, active: b.active !== false, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .select()
    .maybeSingle();
  if (error) throw error;
  if (!data) return res.status(404).json({ error: 'Step not found' });
  res.json(data);
}));

app.get('/api/logs', requireAuth, wrap(async (req, res) => {
  const { data, error } = await supabase
    .from('chase_logs')
    .select('*')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw error;
  res.json(data);
}));

// ---------- owner/admin routes ----------
app.get('/api/admin/overview', requireAuth, requireAdmin, wrap(async (_req, res) => {
  const [prf, inv] = await Promise.all([
    supabase.from('profiles').select('user_id,plan').limit(10000),
    supabase.from('invoices').select('amount,currency,status').limit(50000)
  ]);
  if (prf.error || inv.error) throw prf.error || inv.error;
  const outstanding = {};
  const recovered = {};
  for (const i of inv.data) {
    const bucket = i.status === 'paid' ? recovered : outstanding;
    bucket[i.currency] = (bucket[i.currency] || 0) + Number(i.amount);
  }
  res.json({
    users: prf.data.length,
    pro_users: prf.data.filter((p) => p.plan === 'pro').length,
    invoices: inv.data.length,
    outstanding,
    recovered
  });
}));

app.get('/api/admin/users', requireAuth, requireAdmin, wrap(async (_req, res) => {
  const [prf, inv] = await Promise.all([
    supabase.from('profiles').select('*').order('created_at', { ascending: false }).limit(1000),
    supabase.from('invoices').select('user_id,status').limit(50000)
  ]);
  if (prf.error || inv.error) throw prf.error || inv.error;
  const total = new Map();
  const open = new Map();
  for (const i of inv.data) {
    total.set(i.user_id, (total.get(i.user_id) || 0) + 1);
    if (i.status !== 'paid') open.set(i.user_id, (open.get(i.user_id) || 0) + 1);
  }
  res.json(
    prf.data.map((p) => ({
      user_id: p.user_id,
      email: p.email,
      full_name: p.full_name,
      plan: p.plan,
      created_at: p.created_at,
      invoices: total.get(p.user_id) || 0,
      open_invoices: open.get(p.user_id) || 0
    }))
  );
}));

app.put('/api/admin/users/:id/plan', requireAuth, requireAdmin, wrap(async (req, res) => {
  const plan = req.body?.plan;
  if (!UUID_RE.test(req.params.id) || !['free', 'pro'].includes(plan)) return res.status(400).json({ error: 'Invalid request.' });
  const { data, error } = await supabase.from('profiles').update({ plan }).eq('user_id', req.params.id).select().maybeSingle();
  if (error) throw error;
  if (!data) return res.status(404).json({ error: 'User not found' });
  profileCache.delete(req.params.id);
  res.json({ ok: true, plan: data.plan });
}));

// ---------- automation / webhooks (secret protected, fail closed) ----------
app.post('/api/cron/run', wrap(async (req, res) => {
  if (!env.CRON_SECRET || !safeEqual(req.headers['x-cron-secret'], env.CRON_SECRET)) return res.status(401).json({ error: 'Unauthorized' });
  if (cronRunning) return res.status(409).json({ error: 'Already running' });
  cronRunning = true;
  try {
    res.json({ ok: true, ...(await runDailyChase()) });
  } finally {
    cronRunning = false;
  }
}));

const webhookAuthorized = (req) => Boolean(env.WEBHOOK_SECRET) && safeEqual(req.headers['x-webhook-secret'], env.WEBHOOK_SECRET);

// Your client paid an invoice: payment provider tells us (send the ChaseFlow invoice id).
app.post('/api/webhooks/payment', wrap(async (req, res) => {
  if (!webhookAuthorized(req)) return res.status(401).json({ error: 'Invalid webhook secret' });
  const id = req.body?.invoice_id || req.body?.data?.object?.metadata?.invoice_id;
  if (!UUID_RE.test(String(id || ''))) return res.status(400).json({ error: 'A valid invoice_id is required' });
  const { data, error } = await supabase
    .from('invoices')
    .update({ status: 'paid', auto_chase: false, paid_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .maybeSingle();
  if (error) throw error;
  if (!data) return res.status(404).json({ error: 'Invoice not found' });
  await logEvent(data.user_id, data.id, 'Webhook', 'payment_recovered', `Auto-recovered ${fmtMoney(data.amount, data.currency)} from ${data.client_name} (${data.invoice_number}).`);
  res.json({ ok: true });
}));

// A customer paid YOU for Pro: set their plan by email, e.g. { "email": "a@b.com", "plan": "pro" }.
app.post('/api/webhooks/subscription', wrap(async (req, res) => {
  if (!webhookAuthorized(req)) return res.status(401).json({ error: 'Invalid webhook secret' });
  const email = str(req.body?.email, 254).toLowerCase();
  const plan = req.body?.plan === 'free' ? 'free' : 'pro';
  if (!isEmail(email)) return res.status(400).json({ error: 'A valid email is required' });
  const { data, error } = await supabase.from('profiles').update({ plan }).eq('email', email).select().maybeSingle();
  if (error) throw error;
  if (!data) return res.status(404).json({ error: 'No account with that email' });
  profileCache.delete(data.user_id);
  res.json({ ok: true, plan });
}));

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));

const PORT = Number(env.PORT) || 4000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`ChaseFlow running on port ${PORT}`);
});
