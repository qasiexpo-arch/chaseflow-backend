import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import cron from 'node-cron';
import { createClient } from '@supabase/supabase-js';
import { Resend } from 'resend';

const app = express();
app.use(express.json());

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: allowedOrigins.length ? allowedOrigins : true
}));

// Initialize Supabase
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.warn('Warning: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing in .env');
}
const supabase = createClient(
  process.env.SUPABASE_URL || 'http://localhost:54321',
  process.env.SUPABASE_SERVICE_ROLE_KEY || 'missing-key'
);

// Initialize Resend (Email)
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const FROM_EMAIL = process.env.FROM_EMAIL || 'billing@example.com';
const PAY_LINK_BASE = process.env.PAY_LINK_BASE_URL || 'https://pay.chaseflow.app';

// Helpers
function fmtMoney(amount, currency = 'USD') {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(Number(amount));
}

function renderTemplate(template, inv) {
  const link = inv.pay_link || `${PAY_LINK_BASE}/${inv.invoice_number}`;
  return template
    .replace(/\{\{client_name\}\}/g, inv.client_name)
    .replace(/\{\{invoice_id\}\}/g, inv.invoice_number)
    .replace(/\{\{amount\}\}/g, fmtMoney(inv.amount, inv.currency))
    .replace(/\{\{due_date\}\}/g, inv.due_date)
    .replace(/\{\{pay_link\}\}/g, link);
}

async function sendWhatsAppMessage(toPhone, text) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId || !toPhone) return { skipped: true };

  const cleanPhone = toPhone.replace(/[^\d]/g, '');
  const resp = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: cleanPhone,
      type: 'text',
      text: { body: text }
    })
  });
  return resp.json();
}

async function dispatchReminder(inv, channel, subject, body) {
  const results = {};

  if ((channel === 'Email' || channel === 'Both') && resend) {
    results.email = await resend.emails.send({
      from: FROM_EMAIL,
      to: inv.client_email,
      subject,
      text: body
    });
  }

  if ((channel === 'WhatsApp' || channel === 'Both') && inv.client_phone) {
    results.whatsapp = await sendWhatsAppMessage(inv.client_phone, body);
  }

  await supabase
    .from('invoices')
    .update({
      chases_sent: (inv.chases_sent || 0) + 1,
      last_chased_at: new Date().toISOString()
    })
    .eq('id', inv.id);

  await supabase.from('chase_logs').insert({
    invoice_id: inv.id,
    channel,
    event_type: 'reminder_sent',
    message: `Sent ${channel} reminder to ${inv.client_name} (${inv.invoice_number}).`
  });

  return results;
}

// Health check
app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'chaseflow-backend' }));

// GET all invoices
app.get('/api/invoices', async (_req, res) => {
  const { data, error } = await supabase
    .from('invoices')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// CREATE invoice
app.post('/api/invoices', async (req, res) => {
  const { invoice_number, client_name, client_email, client_phone, amount, currency = 'USD', due_date, auto_chase = true, pay_link } = req.body;
  if (!client_name || !client_email || !amount || !due_date) {
    return res.status(400).json({ error: 'client_name, client_email, amount, and due_date are required.' });
  }
  const today = new Date().toISOString().split('T')[0];
  const status = due_date < today ? 'overdue' : 'due_soon';
  const num = invoice_number || `INV-${Date.now().toString().slice(-5)}`;

  const { data, error } = await supabase
    .from('invoices')
    .insert({ invoice_number: num, client_name, client_email, client_phone, amount, currency, due_date, status, auto_chase, pay_link })
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });
  await supabase.from('chase_logs').insert({
    invoice_id: data.id,
    channel: 'System',
    event_type: 'invoice_created',
    message: `Added invoice ${data.invoice_number} for ${data.client_name} (${fmtMoney(data.amount, data.currency)}).`
  });
  res.status(201).json(data);
});

// MANUAL CHASE an invoice
app.post('/api/invoices/:id/chase', async (req, res) => {
  const { channel = 'Email', subject, body } = req.body;
  const { data: inv, error } = await supabase.from('invoices').select('*').eq('id', req.params.id).single();
  if (error || !inv) return res.status(404).json({ error: 'Invoice not found' });

  const finalSubject = subject || `Reminder: Invoice ${inv.invoice_number}`;
  const finalBody = body || `Hi ${inv.client_name},\n\nFriendly reminder that invoice ${inv.invoice_number} for ${fmtMoney(inv.amount, inv.currency)} is due on ${inv.due_date}.\n\nPay here: ${inv.pay_link || `${PAY_LINK_BASE}/${inv.invoice_number}`}`;

  try {
    const result = await dispatchReminder(inv, channel, finalSubject, finalBody);
    res.json({ ok: true, result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// MARK PAID
app.post('/api/invoices/:id/mark-paid', async (req, res) => {
  const { data, error } = await supabase
    .from('invoices')
    .update({ status: 'paid', auto_chase: false, paid_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error || !data) return res.status(404).json({ error: error?.message || 'Invoice not found' });

  await supabase.from('chase_logs').insert({
    invoice_id: data.id,
    channel: 'System',
    event_type: 'payment_recovered',
    message: `Recovered ${fmtMoney(data.amount, data.currency)} from ${data.client_name} (${data.invoice_number}).`
  });
  res.json(data);
});

// DELETE invoice
app.delete('/api/invoices/:id', async (req, res) => {
  const { error } = await supabase.from('invoices').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// SEQUENCES CRUD
app.get('/api/sequences', async (_req, res) => {
  const { data, error } = await supabase.from('sequence_steps').select('*').order('step_order', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.put('/api/sequences/:id', async (req, res) => {
  const { channel, subject, body, active } = req.body;
  const { data, error } = await supabase
    .from('sequence_steps')
    .update({ channel, subject, body, active, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ACTIVITY LOG
app.get('/api/logs', async (_req, res) => {
  const { data, error } = await supabase.from('chase_logs').select('*').order('created_at', { ascending: false }).limit(25);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// PAYMENT WEBHOOK (auto-mark invoice paid when Stripe / Paystack / Lemon Squeezy fires)
app.post('/api/webhooks/payment', async (req, res) => {
  if (process.env.WEBHOOK_SECRET && req.headers['x-webhook-secret'] !== process.env.WEBHOOK_SECRET) {
    return res.status(401).json({ error: 'Invalid webhook secret' });
  }
  const invoiceNumber = req.body?.invoice_number || req.body?.data?.object?.metadata?.invoice_number;
  if (!invoiceNumber) return res.status(400).json({ error: 'No invoice_number provided' });

  const { data, error } = await supabase
    .from('invoices')
    .update({ status: 'paid', auto_chase: false, paid_at: new Date().toISOString() })
    .eq('invoice_number', invoiceNumber)
    .select()
    .single();
  if (error || !data) return res.status(404).json({ error: 'Invoice not found' });

  await supabase.from('chase_logs').insert({
    invoice_id: data.id,
    channel: 'Webhook',
    event_type: 'payment_recovered',
    message: `Auto-recovered ${fmtMoney(data.amount, data.currency)} from ${data.client_name} (${invoiceNumber}).`
  });
  res.json({ ok: true, invoice: data });
});

// DAILY AUTO-CHASE CRON JOB (Runs every day at 09:00 UTC)
cron.schedule('0 9 * * *', async () => {
  console.log('[CRON] Running daily ChaseFlow invoice check...');
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const [{ data: steps }, { data: openInvoices }] = await Promise.all([
    supabase.from('sequence_steps').select('*').eq('active', true).order('step_order', { ascending: true }),
    supabase.from('invoices').select('*').neq('status', 'paid').eq('auto_chase', true)
  ]);
  if (!steps?.length || !openInvoices?.length) return;

  for (const inv of openInvoices) {
    const due = new Date(`${inv.due_date}T00:00:00Z`);
    const daysSinceDue = Math.round((today - due) / (1000 * 60 * 60 * 24));

    if (daysSinceDue > 0 && inv.status !== 'overdue') {
      await supabase.from('invoices').update({ status: 'overdue' }).eq('id', inv.id);
    }

    const matchingStep = steps.find(s => s.day_offset === daysSinceDue);
    if (!matchingStep) continue;

    try {
      const subject = renderTemplate(matchingStep.subject, inv);
      const body = renderTemplate(matchingStep.body, inv);
      await dispatchReminder(inv, matchingStep.channel, subject, body);
      console.log(`[CRON] Sent ${matchingStep.title} to ${inv.client_email} (${inv.invoice_number})`);
    } catch (err) {
      console.error(`[CRON] Failed for ${inv.invoice_number}:`, err.message);
    }
  }
});

const PORT = Number(process.env.PORT) || 4000;
app.listen(PORT, () => {
  console.log(`ChaseFlow backend running on http://localhost:${PORT}`);
});
