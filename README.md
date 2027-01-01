# ChaseFlow — Live Backend & Automation Engine

This folder contains the real, production-ready backend that turns your ChaseFlow front-end demo into a live automated SaaS.

## What's Inside
- `supabase/schema.sql` — Database tables (`invoices`, `sequence_steps`, `chase_logs`) + default chase templates.
- `server.js` — Express REST API, Resend email sender, WhatsApp Business Cloud API sender, payment webhook, and daily 09:00 UTC auto-chase cron job.
- `.env.example` — Template for your API keys.
- `package.json` — Dependencies (`express`, `@supabase/supabase-js`, `resend`, `node-cron`).

## 5-Step Setup (Free Tiers to Start)

1. **Create your database (Supabase)**
   - Go to [supabase.com](https://supabase.com), create a free project.
   - Open **SQL Editor**, paste all of `supabase/schema.sql`, and click **Run**.
   - Copy your **Project URL** and **Service Role Key** from **Settings → API**.

2. **Get your email key (Resend)**
   - Go to [resend.com](https://resend.com), create a free account.
   - Generate an API key (`RESEND_API_KEY`) and verify a sending domain (or use their sandbox address for testing).

3. **Optional: WhatsApp reminders**
   - In Meta Business / WhatsApp Cloud API, copy `WHATSAPP_ACCESS_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID`. Leave blank to run Email-only.

4. **Configure & run locally**
   ```bash
   cp .env.example .env
   # Paste your keys into .env
   npm install
   npm start
   ```
   Test: open `http://localhost:4000/health` in your browser.

5. **Deploy live (24/7 cron job)**
   - Push this folder to GitHub.
   - Connect it to [Railway](https://railway.app) or [Render](https://render.com) as a Node.js web service.
   - Add your `.env` variables in the dashboard and deploy.
