-- ChaseFlow database schema (multi-user). Run in Supabase -> SQL Editor on a fresh project.
-- Every table has Row Level Security ON with no public policies: only the backend (secret key) can read/write.

create extension if not exists "pgcrypto";

-- 1. One profile per signed-in user (plan = what they pay for)
create table if not exists public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text,
  plan text not null default 'free' check (plan in ('free', 'pro')),
  created_at timestamptz not null default now()
);

-- 2. Invoices (each belongs to one user)
create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  invoice_number text not null,
  client_name text not null,
  client_email text not null,
  client_phone text,
  amount numeric(12, 2) not null check (amount > 0),
  currency text not null default 'USD',
  due_date date not null,
  status text not null default 'due_soon' check (status in ('due_soon', 'overdue', 'paid')),
  auto_chase boolean not null default true,
  chases_sent integer not null default 0,
  last_step_sent integer not null default 0, -- highest automatic step already sent (prevents repeats)
  last_chased_at timestamptz,
  paid_at timestamptz,
  pay_link text,
  created_at timestamptz not null default now()
);
create unique index if not exists invoices_user_number on public.invoices (user_id, invoice_number);
create index if not exists idx_invoices_user_created on public.invoices (user_id, created_at desc);
create index if not exists idx_invoices_status_due on public.invoices (status, due_date);

-- 3. Reminder sequence. Rows with user_id NULL are the default templates copied to each new user.
create table if not exists public.sequence_steps (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  step_order integer not null,
  day_offset integer not null, -- e.g. -3 = 3 days before due, +7 = 7 days overdue
  title text not null,
  channel text not null default 'Email' check (channel in ('Email', 'WhatsApp', 'Both')),
  subject text not null,
  body text not null,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);
create unique index if not exists sequence_steps_owner_order on public.sequence_steps (user_id, step_order);

-- 4. Activity / audit log
create table if not exists public.chase_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  invoice_id uuid references public.invoices(id) on delete cascade,
  channel text not null,
  event_type text not null, -- 'reminder_sent', 'reminder_failed', 'payment_recovered', 'invoice_created'
  message text not null,
  created_at timestamptz not null default now()
);
create index if not exists idx_chase_logs_user on public.chase_logs (user_id, created_at desc);

alter table public.profiles enable row level security;
alter table public.invoices enable row level security;
alter table public.sequence_steps enable row level security;
alter table public.chase_logs enable row level security;

-- Default reminder templates (E'' strings so \n becomes a real line break)
insert into public.sequence_steps (user_id, step_order, day_offset, title, channel, subject, body, active)
select null, v.step_order, v.day_offset, v.title, v.channel, v.subject, v.body, true
from (values
  (1, -3, 'Upcoming Due Notice', 'Email', 'Reminder: Invoice {{invoice_id}} due {{due_date}}',
    E'Hi {{client_name}},\n\nThis is a friendly reminder that invoice {{invoice_id}} for {{amount}} is due on {{due_date}}.\n\nHow to pay: {{pay_link}}\n\nThank you,\n{{sender_name}}'),
  (2, 1, 'Past-Due Follow-Up', 'Email', 'Invoice {{invoice_id}} is now past due',
    E'Hi {{client_name}},\n\nInvoice {{invoice_id}} for {{amount}} was due on {{due_date}} and is now past due. Please arrange payment as soon as you can.\n\nHow to pay: {{pay_link}}\n\nThank you,\n{{sender_name}}'),
  (3, 7, 'Escalated Reminder', 'Both', 'Follow-up: {{invoice_id}} (7 days overdue)',
    E'Hi {{client_name}},\n\nWe still have not received payment for invoice {{invoice_id}} ({{amount}}), which was due on {{due_date}}. Please confirm when we can expect funds.\n\nHow to pay: {{pay_link}}\n\nThank you,\n{{sender_name}}'),
  (4, 14, 'Final Automated Notice', 'Both', 'Final Notice: Invoice {{invoice_id}} — {{amount}}',
    E'Hi {{client_name}},\n\nThis is a final reminder about overdue invoice {{invoice_id}} ({{amount}}), due on {{due_date}}. Please settle it today to avoid any interruption to service.\n\nHow to pay: {{pay_link}}\n\nThank you,\n{{sender_name}}')
) as v(step_order, day_offset, title, channel, subject, body)
where not exists (select 1 from public.sequence_steps where user_id is null);
