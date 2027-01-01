-- Run this SQL in your Supabase Dashboard -> SQL Editor

create extension if not exists "pgcrypto";

-- 1. Invoices table
create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  invoice_number text not null unique,
  client_name text not null,
  client_email text not null,
  client_phone text,
  amount numeric(12, 2) not null check (amount > 0),
  currency text not null default 'USD',
  due_date date not null,
  status text not null default 'due_soon' check (status in ('due_soon', 'overdue', 'paid')),
  auto_chase boolean not null default true,
  chases_sent integer not null default 0,
  last_chased_at timestamptz,
  paid_at timestamptz,
  pay_link text,
  created_at timestamptz not null default now()
);

-- 2. Automated chase sequence templates
create table if not exists public.sequence_steps (
  id uuid primary key default gen_random_uuid(),
  step_order integer not null unique,
  day_offset integer not null, -- e.g. -3 = 3 days before due, +7 = 7 days overdue
  title text not null,
  channel text not null default 'Email' check (channel in ('Email', 'WhatsApp', 'Both')),
  subject text not null,
  body text not null,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

-- 3. Activity / audit log
create table if not exists public.chase_logs (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid references public.invoices(id) on delete cascade,
  channel text not null,
  event_type text not null, -- 'reminder_sent', 'payment_recovered', 'invoice_created'
  message text not null,
  created_at timestamptz not null default now()
);

-- Lock the tables down: only the backend (service_role key) can touch them.
-- Without this, anyone holding your public anon key could read/write invoices.
alter table public.invoices enable row level security;
alter table public.sequence_steps enable row level security;
alter table public.chase_logs enable row level security;

-- Seed default balanced sequence steps (E'' strings so \n becomes a real line break)
insert into public.sequence_steps (step_order, day_offset, title, channel, subject, body, active)
values
  (1, -3, 'Upcoming Due Notice', 'Email', 'Reminder: Invoice {{invoice_id}} due {{due_date}}', E'Hi {{client_name}},\n\nThis is a courtesy reminder that invoice {{invoice_id}} for {{amount}} is due on {{due_date}}.\n\nPay securely here: {{pay_link}}\n\nThank you!', true),
  (2, 1, 'Past-Due Follow-Up', 'Email', 'Invoice {{invoice_id}} is now past due', E'Hi {{client_name}},\n\nInvoice {{invoice_id}} for {{amount}} was due on {{due_date}}. Please arrange payment using the link below:\n\n{{pay_link}}', true),
  (3, 7, 'Escalated Reminder', 'Both', 'Follow-up: {{invoice_id}} (7 days overdue)', E'Hi {{client_name}},\n\nWe still have not received payment for invoice {{invoice_id}} ({{amount}}), due {{due_date}}. Please confirm when we can expect funds.\n\nPay now: {{pay_link}}', true),
  (4, 14, 'Final Automated Notice', 'Both', 'Final Notice: Invoice {{invoice_id}} — {{amount}}', E'Hi {{client_name}},\n\nThis is a final automated reminder regarding overdue invoice {{invoice_id}} ({{amount}}). Please settle today via {{pay_link}} to avoid service pause.', true)
on conflict (step_order) do nothing;

create index if not exists idx_invoices_status_due on public.invoices (status, due_date);
create index if not exists idx_chase_logs_created on public.chase_logs (created_at desc);
