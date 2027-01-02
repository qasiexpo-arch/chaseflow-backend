'use strict';

const C = window.CHASEFLOW || {};
const $root = document.getElementById('root');
const state = { me: null, invoices: [], steps: [], logs: [], admin: null, tab: 'invoices', userId: null };
let sb = null;

const GOOGLE_SVG =
  '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';

// ---------- tiny DOM helper (always uses text nodes, so client data can never inject HTML) ----------
const PROPS = new Set(['checked', 'selected', 'disabled', 'value']);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (PROPS.has(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const logo = () => h('span', { class: 'logo' }, '\u2713');

// ---------- formatting ----------
function money(a, c = 'USD') {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: c }).format(Number(a));
  } catch {
    return `${c} ${Number(a).toFixed(2)}`;
  }
}
const fmtDate = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const fmtTime = (t) => new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
function sumByCurrency(items) {
  const m = {};
  for (const i of items) m[i.currency] = (m[i.currency] || 0) + Number(i.amount);
  const entries = Object.entries(m);
  return entries.length ? entries.map(([c, a]) => money(a, c)).join(' \u00b7 ') : money(0);
}
function dayText(n) {
  if (n < 0) return `${-n} day${n === -1 ? '' : 's'} before the due date`;
  if (n === 0) return 'On the due date';
  return `${n} day${n === 1 ? '' : 's'} after the due date`;
}
function toast(msg, bad) {
  const t = h('div', { class: 'toast' + (bad ? ' bad' : '') }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 5000);
}

// ---------- API ----------
async function api(path, { method = 'GET', body } = {}) {
  const { data } = await sb.auth.getSession();
  const session = data.session;
  if (!session) {
    viewAuth();
    throw Object.assign(new Error('Not signed in'), { status: 401 });
  }
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
    body: body ? JSON.stringify(body) : undefined
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401) sb.auth.signOut();
  if (!res.ok) throw Object.assign(new Error(json.error || 'Request failed'), { status: res.status, code: json.code });
  return json;
}

// Runs a button action: disables the button, shows errors, offers upgrade when the plan limit is hit.
async function act(btn, fn) {
  if (btn) btn.disabled = true;
  try {
    await fn();
  } catch (e) {
    if (e.code === 'plan_limit') showUpgrade(e.message);
    else toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function upgrade() {
  if (C.upgradeUrl) {
    window.open(C.upgradeUrl, '_blank', 'noopener');
  } else {
    const subject = encodeURIComponent('Upgrade my ChaseFlow account to Pro');
    const body = encodeURIComponent(`Please upgrade my ChaseFlow account to Pro. My account email is ${state.me ? state.me.email : ''}`);
    window.location.href = `mailto:${C.supportEmail}?subject=${subject}&body=${body}`;
  }
}

function showUpgrade(message) {
  const bg = h(
    'div',
    { class: 'modal-bg', onclick: (e) => e.target === bg && bg.remove() },
    h(
      'div',
      { class: 'card modal' },
      h('h2', {}, 'Upgrade to Pro'),
      h('p', {}, message || 'Unlock unlimited invoices.'),
      h('p', { class: 'muted' }, `Pro is ${C.proPrice}. Your account is upgraded as soon as your payment is confirmed.`),
      h('div', { class: 'btns' }, h('button', { onclick: () => bg.remove() }, 'Not now'), h('button', { class: 'primary', onclick: upgrade }, 'Upgrade'))
    )
  );
  document.body.append(bg);
}

// ---------- login / sign up ----------
function viewAuth(mode = 'signin', note = null) {
  const isUp = mode === 'signup';
  const email = h('input', { type: 'email', required: true, autocomplete: 'email', placeholder: 'you@example.com' });
  const pass = h('input', { type: 'password', required: true, minlength: '6', autocomplete: isUp ? 'new-password' : 'current-password', placeholder: 'Password (min 6 characters)' });
  const submit = h('button', { class: 'primary', type: 'submit' }, isUp ? 'Create account' : 'Sign in');
  const google = h('button', { class: 'google', type: 'button', onclick: googleLogin });
  google.innerHTML = `${GOOGLE_SVG}<span>Continue with Google</span>`;

  const form = h(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        submit.disabled = true;
        await emailAuth(mode, email.value.trim(), pass.value);
        submit.disabled = false;
      }
    },
    h('div', {}, h('label', {}, 'Email'), email),
    h('div', {}, h('label', {}, 'Password'), pass),
    submit
  );

  $root.replaceChildren(
    h(
      'div',
      { class: 'auth-wrap' },
      h(
        'section',
        { class: 'hero' },
        h('div', { class: 'brand' }, logo(), 'ChaseFlow'),
        h('h1', {}, 'Get paid on time, automatically.'),
        h('p', { class: 'lead' }, 'ChaseFlow sends friendly, escalating payment reminders to your clients, so you never have to chase an invoice by hand again.'),
        h(
          'ul',
          { class: 'points' },
          h('li', {}, 'Add an invoice in 20 seconds'),
          h('li', {}, 'Reminders go out before and after the due date'),
          h('li', {}, 'Clients reply straight to you'),
          h('li', {}, 'See what is owed and what you have recovered')
        ),
        h(
          'div',
          { class: 'pricing' },
          h('div', { class: 'plan' }, h('strong', {}, 'Free'), h('span', {}, `Up to ${C.freeLimit} open invoices`)),
          h('div', { class: 'plan pro' }, h('strong', {}, `Pro \u00b7 ${C.proPrice}`), h('span', {}, 'Unlimited invoices'))
        ),
        h('p', { class: 'muted', style: 'margin-top:1.5rem' }, h('a', { href: '/privacy' }, 'Privacy Policy'), ' \u00b7 ', h('a', { href: '/terms' }, 'Terms of Service'))
      ),
      h(
        'section',
        { class: 'card auth-card' },
        h('h2', {}, isUp ? 'Create your account' : 'Welcome back'),
        note && h('div', { class: 'note' + (note.bad ? ' bad' : '') }, note.text),
        google,
        h('div', { class: 'divider' }, 'or use your email'),
        form,
        h(
          'p',
          { class: 'muted', style: 'margin-top:1rem' },
          isUp ? 'Already have an account? ' : 'New here? ',
          h('button', { class: 'link', type: 'button', onclick: () => viewAuth(isUp ? 'signin' : 'signup') }, isUp ? 'Sign in' : 'Create an account'),
          !isUp && [' \u00b7 ', h('button', { class: 'link', type: 'button', onclick: () => forgotPassword(email) }, 'Forgot password?')]
        )
      )
    )
  );
}

async function googleLogin() {
  const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: window.location.origin } });
  if (error) toast(error.message, true);
}

async function emailAuth(mode, email, password) {
  if (mode === 'signup') {
    const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: window.location.origin } });
    if (error) return viewAuth(mode, { text: error.message, bad: true });
    if (!data.session) return viewAuth('signin', { text: 'Account created. Check your inbox, click the confirmation link, then sign in.' });
  } else {
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) return viewAuth(mode, { text: error.message, bad: true });
  }
}

async function forgotPassword(emailInput) {
  const email = emailInput.value.trim();
  if (!email) return toast('Type your email above first.', true);
  const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin });
  if (error) return toast(error.message, true);
  toast('Password reset email sent. Check your inbox.');
}

function viewNewPassword() {
  const pass = h('input', { type: 'password', required: true, minlength: '6', autocomplete: 'new-password', placeholder: 'New password' });
  $root.replaceChildren(
    h(
      'div',
      { class: 'auth-wrap', style: 'grid-template-columns:1fr;max-width:460px' },
      h(
        'section',
        { class: 'card auth-card' },
        h('h2', {}, 'Choose a new password'),
        h(
          'form',
          {
            onsubmit: async (e) => {
              e.preventDefault();
              const { error } = await sb.auth.updateUser({ password: pass.value });
              if (error) return toast(error.message, true);
              toast('Password updated.');
              const { data } = await sb.auth.getSession();
              state.userId = data.session.user.id;
              boot();
            }
          },
          h('div', {}, h('label', {}, 'New password'), pass),
          h('button', { class: 'primary', type: 'submit' }, 'Save password')
        )
      )
    )
  );
}

function viewBlocked(message) {
  $root.replaceChildren(
    h(
      'div',
      { class: 'auth-wrap', style: 'grid-template-columns:1fr;max-width:460px' },
      h('section', { class: 'card auth-card' }, h('h2', {}, 'One more step'), h('p', {}, message), h('button', { onclick: () => sb.auth.signOut() }, 'Sign out'))
    )
  );
}

// ---------- app shell ----------
async function boot() {
  try {
    state.me = await api('/api/me');
    state.tab = 'invoices';
    renderShell();
    document.getElementById('content').replaceChildren(h('p', { class: 'loading' }, 'Loading...'));
    await Promise.all([loadInvoices(), loadLogs()]);
    renderTab();
  } catch (e) {
    if (e.status === 403) return viewBlocked(e.message);
    toast(e.message, true);
  }
}

function renderShell() {
  const me = state.me;
  const tabs = [
    ['invoices', 'Invoices'],
    ['sequence', 'Reminder sequence'],
    ['activity', 'Activity']
  ];
  if (me.is_admin) tabs.push(['admin', 'Admin']);
  $root.replaceChildren(
    h(
      'header',
      { class: 'top' },
      h('div', { class: 'brand' }, logo(), 'ChaseFlow'),
      h(
        'div',
        { class: 'right' },
        h('span', { class: 'badge' + (me.plan === 'pro' ? ' pro' : '') }, me.is_admin ? 'Owner' : me.plan === 'pro' ? 'Pro' : 'Free'),
        h('span', { class: 'muted' }, me.email),
        me.plan !== 'pro' && h('button', { class: 'small primary', onclick: upgrade }, 'Upgrade'),
        h('button', { class: 'small', onclick: () => sb.auth.signOut() }, 'Sign out')
      )
    ),
    h('nav', { class: 'tabs' }, tabs.map(([id, label]) => h('button', { class: state.tab === id ? 'active' : '', onclick: () => switchTab(id) }, label))),
    h('main', {}, h('div', { id: 'content' }))
  );
}

async function switchTab(id) {
  state.tab = id;
  renderShell();
  document.getElementById('content').replaceChildren(h('p', { class: 'loading' }, 'Loading...'));
  try {
    if (id === 'invoices') await Promise.all([loadInvoices(), refreshMe()]);
    if (id === 'sequence') await loadSteps();
    if (id === 'activity') await loadLogs();
    if (id === 'admin') await loadAdmin();
  } catch (e) {
    toast(e.message, true);
  }
  renderTab();
}

function renderTab() {
  const map = { invoices: tabInvoices, sequence: tabSequence, activity: tabActivity, admin: tabAdmin };
  const box = document.getElementById('content');
  if (box) box.replaceChildren(...[].concat(map[state.tab]()).filter(Boolean));
}

const loadInvoices = async () => (state.invoices = await api('/api/invoices'));
const loadSteps = async () => (state.steps = await api('/api/sequences'));
const loadLogs = async () => (state.logs = await api('/api/logs'));
const refreshMe = async () => (state.me = await api('/api/me'));
async function loadAdmin() {
  const [overview, users] = await Promise.all([api('/api/admin/overview'), api('/api/admin/users')]);
  state.admin = { overview, users };
}
async function reloadInvoices() {
  await Promise.all([loadInvoices(), loadLogs(), refreshMe()]);
  renderTab();
}

// ---------- invoices tab ----------
const stat = (label, value, kind = '') => h('div', { class: `card stat ${kind}` }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value));

function tabInvoices() {
  const me = state.me;
  const open = state.invoices.filter((i) => i.status !== 'paid');
  const overdue = state.invoices.filter((i) => i.status === 'overdue');
  const paid = state.invoices.filter((i) => i.status === 'paid');
  return [
    me.plan !== 'pro' &&
      h(
        'div',
        { class: 'banner' },
        h('span', {}, `Free plan: ${me.open_invoices} of ${me.free_limit} open invoices used.`),
        h('button', { class: 'primary small', onclick: upgrade }, `Upgrade to Pro (${C.proPrice})`)
      ),
    h('div', { class: 'stats' }, stat('Outstanding', sumByCurrency(open)), stat('Overdue', sumByCurrency(overdue), 'bad'), stat('Recovered', sumByCurrency(paid), 'good'), stat('Open invoices', String(open.length))),
    h('section', { class: 'card' }, h('h2', {}, 'Add an invoice'), invoiceForm()),
    h('section', { class: 'card' }, h('h2', {}, 'Your invoices'), invoiceTable())
  ];
}

function invoiceForm() {
  const due = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  const field = (label, input, cls = '') => h('div', { class: cls }, h('label', {}, label), input);
  const currencies = ['USD', 'ZAR', 'EUR', 'GBP', 'ZWG', 'KES', 'NGN', 'GHS', 'AUD', 'CAD'];
  const form = h(
    'form',
    {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        const btn = form.querySelector('button[type=submit]');
        act(btn, async () => {
          const fd = Object.fromEntries(new FormData(form));
          await api('/api/invoices', { method: 'POST', body: fd });
          form.reset();
          toast('Invoice added. Reminders will go out automatically.');
          await reloadInvoices();
        });
      }
    },
    field('Client name', h('input', { name: 'client_name', required: true, maxlength: '120', placeholder: 'Acme Ltd' })),
    field('Client email', h('input', { name: 'client_email', type: 'email', required: true, placeholder: 'accounts@acme.com' })),
    field('Client phone (optional)', h('input', { name: 'client_phone', maxlength: '30', placeholder: '+263 77 123 4567' })),
    field('Amount', h('input', { name: 'amount', type: 'number', step: '0.01', min: '0.01', required: true, placeholder: '500.00' })),
    field('Currency', h('select', { name: 'currency' }, currencies.map((c) => h('option', { value: c, selected: c === 'USD' }, c)))),
    field('Due date', h('input', { name: 'due_date', type: 'date', required: true, value: due })),
    field('Invoice number (optional)', h('input', { name: 'invoice_number', maxlength: '40', placeholder: 'Auto-generated if empty' })),
    field('How should they pay? (link or instructions)', h('input', { name: 'pay_link', maxlength: '500', placeholder: 'https://... or EcoCash 077... or bank details' }), 'wide'),
    h('div', {}, h('button', { class: 'primary', type: 'submit' }, 'Add invoice'))
  );
  return form;
}

function invoiceTable() {
  if (!state.invoices.length) return h('div', { class: 'empty' }, 'No invoices yet. Add your first one above and ChaseFlow will remind the client automatically.');
  const label = { paid: 'Paid', overdue: 'Overdue', due_soon: 'Due soon' };
  return h(
    'div',
    { class: 'scroll' },
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, ['Invoice', 'Client', 'Amount', 'Due', 'Status', 'Reminders', ''].map((t) => h('th', {}, t)))),
      h(
        'tbody',
        {},
        state.invoices.map((i) =>
          h(
            'tr',
            {},
            h('td', {}, i.invoice_number),
            h('td', {}, h('div', {}, i.client_name), h('div', { class: 'muted' }, i.client_email)),
            h('td', {}, money(i.amount, i.currency)),
            h('td', {}, fmtDate(i.due_date)),
            h('td', {}, h('span', { class: `pill ${i.status}` }, label[i.status])),
            h('td', {}, String(i.chases_sent || 0), i.last_chased_at ? h('div', { class: 'muted' }, fmtTime(i.last_chased_at)) : null),
            h(
              'td',
              { class: 'actions' },
              i.status !== 'paid' &&
                h('button', { class: 'small', onclick: (e) => act(e.currentTarget, async () => { await api(`/api/invoices/${i.id}/chase`, { method: 'POST', body: { channel: 'Email' } }); toast(`Reminder sent to ${i.client_name}.`); await reloadInvoices(); }) }, 'Remind now'),
              i.status !== 'paid' &&
                h('button', { class: 'small', onclick: (e) => act(e.currentTarget, async () => { await api(`/api/invoices/${i.id}/mark-paid`, { method: 'POST' }); toast('Marked as paid. Nice work!'); await reloadInvoices(); }) }, 'Mark paid'),
              h('button', { class: 'small danger', onclick: (e) => confirm(`Delete invoice ${i.invoice_number}?`) && act(e.currentTarget, async () => { await api(`/api/invoices/${i.id}`, { method: 'DELETE' }); await reloadInvoices(); }) }, 'Delete')
            )
          )
        )
      )
    )
  );
}

// ---------- sequence tab ----------
function tabSequence() {
  if (!state.steps.length) return h('div', { class: 'card empty' }, 'Your reminder sequence will appear here.');
  return [
    h('div', { class: 'card' }, h('h2', {}, 'Your automatic reminders'), h('p', { class: 'muted' }, 'These go out by themselves once a day. Use these placeholders in any message: {{client_name}} {{invoice_id}} {{amount}} {{due_date}} {{pay_link}} {{sender_name}}. WhatsApp only sends if it has been connected by the owner and the client has a phone number.')),
    ...state.steps.map(stepCard)
  ];
}

function stepCard(s) {
  const channel = h('select', {}, ['Email', 'Both', 'WhatsApp'].map((c) => h('option', { value: c, selected: c === s.channel }, c === 'Both' ? 'Email + WhatsApp' : c)));
  const subject = h('input', { value: s.subject, maxlength: '200' });
  const body = h('textarea', { value: s.body, maxlength: '5000' });
  const active = h('input', { type: 'checkbox', checked: s.active });
  const save = h('button', { class: 'primary small' }, 'Save');
  save.addEventListener('click', () =>
    act(save, async () => {
      const updated = await api(`/api/sequences/${s.id}`, { method: 'PUT', body: { channel: channel.value, subject: subject.value, body: body.value, active: active.checked } });
      Object.assign(s, updated);
      toast('Saved.');
    })
  );
  return h(
    'section',
    { class: 'card step' },
    h('div', { class: 'head' }, h('div', {}, h('h3', {}, `${s.step_order}. ${s.title}`), h('div', { class: 'muted' }, dayText(s.day_offset))), h('label', { class: 'check' }, active, 'Active')),
    h('div', { class: 'row' }, h('div', {}, h('label', {}, 'Send by'), channel), h('div', {}, h('label', {}, 'Subject'), subject)),
    h('div', {}, h('label', {}, 'Message'), body),
    h('div', {}, save)
  );
}

// ---------- activity tab ----------
function tabActivity() {
  return h(
    'section',
    { class: 'card' },
    h('h2', {}, 'Recent activity'),
    state.logs.length
      ? state.logs.map((l) => h('div', { class: `log ${l.event_type}` }, h('div', { class: 'time' }, fmtTime(l.created_at)), h('div', { class: 'msg' }, l.message)))
      : h('div', { class: 'empty' }, 'Nothing yet. Reminders and payments will show up here.')
  );
}

// ---------- admin tab ----------
function tabAdmin() {
  const a = state.admin;
  if (!a) return h('div', { class: 'card empty' }, 'Loading...');
  const ov = a.overview;
  const cur = (obj) => {
    const e = Object.entries(obj);
    return e.length ? e.map(([c, v]) => money(v, c)).join(' \u00b7 ') : money(0);
  };
  return [
    h('div', { class: 'stats' }, stat('Users', String(ov.users)), stat('Pro customers', String(ov.pro_users), 'good'), stat('Invoices tracked', String(ov.invoices)), stat('Outstanding (all users)', cur(ov.outstanding), 'bad'), stat('Recovered (all users)', cur(ov.recovered), 'good')),
    h(
      'section',
      { class: 'card' },
      h('h2', {}, 'Your customers'),
      h('p', { class: 'muted' }, `When someone pays you for Pro (${C.proPrice}), set their plan to Pro here and save. To automate it later, your payment provider can call /api/webhooks/subscription.`),
      h(
        'div',
        { class: 'scroll' },
        h(
          'table',
          {},
          h('thead', {}, h('tr', {}, ['Customer', 'Joined', 'Invoices (open)', 'Plan', ''].map((t) => h('th', {}, t)))),
          h(
            'tbody',
            {},
            a.users.map((u) => {
              const plan = h('select', {}, ['free', 'pro'].map((p) => h('option', { value: p, selected: p === u.plan }, p === 'pro' ? 'Pro' : 'Free')));
              const btn = h('button', { class: 'small primary' }, 'Save');
              btn.addEventListener('click', () => act(btn, async () => { await api(`/api/admin/users/${u.user_id}/plan`, { method: 'PUT', body: { plan: plan.value } }); u.plan = plan.value; toast(`${u.email} is now on ${plan.value === 'pro' ? 'Pro' : 'Free'}.`); }));
              return h('tr', {}, h('td', {}, h('div', {}, u.full_name || u.email), h('div', { class: 'muted' }, u.email)), h('td', {}, fmtTime(u.created_at)), h('td', {}, `${u.invoices} (${u.open_invoices})`), h('td', {}, plan), h('td', {}, btn));
            })
          )
        )
      )
    )
  ];
}

// ---------- start ----------
function init() {
  if (!C.supabaseUrl || !C.supabaseKey) {
    $root.replaceChildren(h('div', { class: 'empty' }, 'ChaseFlow is not configured yet (missing Supabase keys).'));
    return;
  }
  sb = window.supabase.createClient(C.supabaseUrl, C.supabaseKey);
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY') return setTimeout(viewNewPassword, 0);
    if (!session) {
      state.userId = null;
      state.me = null;
      return setTimeout(() => viewAuth(), 0);
    }
    if (state.userId === session.user.id) return;
    state.userId = session.user.id;
    setTimeout(boot, 0);
  });
}
init();
