# ChaseFlow: automatic invoice reminders (API + dashboard)

One Node service that serves the dashboard website and the API. Users sign in with Google or email, add invoices, and ChaseFlow sends escalating payment reminders. Free accounts are limited to a few open invoices; Pro is unlimited. That limit is how you earn.

## What's inside
- `server.js`: Express API (login required on every call), per-user data, plan limits, admin endpoints, daily reminder job, payment webhooks.
- `lib.js` + `test/`: pure logic (templates, which reminder to send) with tests. Run `npm test`.
- `public/`: the website (login, invoices, reminder sequence, activity, admin tab).
- `supabase/schema.sql`: database tables (all locked with Row Level Security).

## Environment variables
See `.env.example`. The important ones:
- `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (secret key), `SUPABASE_PUBLISHABLE_KEY`
- `ADMIN_EMAILS`: your sign-in email, which unlocks the Admin tab
- `RESEND_API_KEY`, `FROM_EMAIL`
- `CRON_SECRET`: protects `POST /api/cron/run`, which sends the day's reminders
- `WEBHOOK_SECRET`: protects the payment webhooks
- `UPGRADE_URL`, `PRO_PRICE_TEXT`, `FREE_INVOICE_LIMIT`: your pricing

## Google login
1. Google Cloud Console -> APIs & Services -> Credentials -> Create OAuth client ID (Web application). Add this Authorized redirect URI: `https://<your-project>.supabase.co/auth/v1/callback`.
2. Supabase -> Authentication -> Sign In / Providers -> Google: enable it and paste the Client ID and Secret.
3. Supabase -> Authentication -> URL Configuration: set Site URL to your app URL and add it to Redirect URLs.

## Daily reminders
The reminder job is triggered from outside (`POST /api/cron/run` with header `x-cron-secret`), so it works even when a free host puts the server to sleep. This project schedules it with Supabase `pg_cron` + `pg_net`.

## Getting paid for Pro
Customers pay you through any payment link you can receive money with. Then either set their plan to Pro in the Admin tab, or have your payment provider call `POST /api/webhooks/subscription` with header `x-webhook-secret` and body `{"email":"customer@example.com","plan":"pro"}`.

## Email sending
With Resend's test sender (`onboarding@resend.dev`) you can only email your own Resend address. Verify your own domain in Resend and set `FROM_EMAIL` (for example `billing@yourdomain.com`) before real clients use it.
