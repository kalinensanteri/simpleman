// Cloudflare Worker: Simpleman waitlist + contact-message API and password-protected dataroom.
// Static files are served by the [assets] config; this only runs for paths
// that don't match a static file (e.g. /api/*, /dataroom).
//
// Bindings (see wrangler.toml):
//   DB                  D1 database (schema in worker/schema.sql)
//   ASSETS              static assets
//   DATAROOM_PASSWORD   secret: `npx wrangler secret put DATAROOM_PASSWORD`

const MAX_LEN = 2000;
const FIELDS = ['based', 'about', 'people', 'anything_else', 'email'];
const MESSAGE_FIELDS = ['name', 'organisation', 'email', 'message'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The messages table is created on first use, so no manual migration is needed.
let messagesReady = false;
async function ensureMessages(env) {
  if (messagesReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS messages (
       id           INTEGER PRIMARY KEY AUTOINCREMENT,
       created_at   TEXT NOT NULL DEFAULT (datetime('now')),
       name         TEXT,
       organisation TEXT,
       email        TEXT NOT NULL,
       message      TEXT NOT NULL,
       country      TEXT,
       user_agent   TEXT
     )`
  ).run();
  messagesReady = true;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (path === '/api/waitlist') {
        if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
        return await submit(request, env);
      }

      if (path === '/api/contact') {
        if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
        return await submitMessage(request, env);
      }

      if (path === '/dataroom' || path.startsWith('/dataroom/')) {
        const denied = checkAuth(request, env);
        if (denied) return denied;

        if (path === '/dataroom' && request.method === 'GET') return await dataroom(env);
        if (path === '/dataroom/export.csv' && request.method === 'GET') return await exportCsv(env);
        if (path === '/dataroom/delete' && request.method === 'POST') return await remove(request, env);
        return new Response('Not found', { status: 404 });
      }
    } catch (err) {
      console.error(err);
      return json({ error: 'Server error' }, 500);
    }

    return env.ASSETS.fetch(request);
  },
};

/* ---------- public: form submission ---------- */

async function readBody(request) {
  const type = request.headers.get('content-type') || '';
  if (type.includes('application/json')) return await request.json().catch(() => null);
  const form = await request.formData().catch(() => null);
  return form && Object.fromEntries(form);
}

async function submit(request, env) {
  const data = await readBody(request);
  if (!data || typeof data !== 'object') return json({ error: 'Invalid request' }, 400);

  // Honeypot: real visitors never see or fill this field.
  if (data.website) return json({ ok: true });

  const row = {};
  for (const f of FIELDS) row[f] = String(data[f] ?? '').trim().slice(0, MAX_LEN);

  if (!EMAIL_RE.test(row.email) || row.email.length > 254) {
    return json({ error: 'Please enter a valid email address.' }, 400);
  }

  await env.DB.prepare(
    `INSERT INTO waitlist (based, about, people, anything_else, email, country, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    row.based, row.about, row.people, row.anything_else, row.email,
    request.cf?.country || null,
    (request.headers.get('user-agent') || '').slice(0, 300)
  ).run();

  return json({ ok: true });
}

async function submitMessage(request, env) {
  const data = await readBody(request);
  if (!data || typeof data !== 'object') return json({ error: 'Invalid request' }, 400);
  if (data.website) return json({ ok: true }); // honeypot

  const row = {};
  for (const f of MESSAGE_FIELDS) row[f] = String(data[f] ?? '').trim().slice(0, MAX_LEN);
  if (!EMAIL_RE.test(row.email) || row.email.length > 254) {
    return json({ error: 'Please enter a valid email address.' }, 400);
  }
  if (!row.message) return json({ error: 'Please write a message.' }, 400);

  await ensureMessages(env);
  await env.DB.prepare(
    `INSERT INTO messages (name, organisation, email, message, country, user_agent)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(
    row.name, row.organisation, row.email, row.message,
    request.cf?.country || null,
    (request.headers.get('user-agent') || '').slice(0, 300)
  ).run();

  return json({ ok: true });
}

/* ---------- private: dataroom ---------- */

function checkAuth(request, env) {
  const expected = env.DATAROOM_PASSWORD;
  if (!expected) return new Response('Dataroom password is not configured.', { status: 503 });

  const header = request.headers.get('authorization') || '';
  let password = '';
  if (header.startsWith('Basic ')) {
    try {
      const decoded = atob(header.slice(6));
      password = decoded.slice(decoded.indexOf(':') + 1);
    } catch { /* fall through to 401 */ }
  }
  if (password && safeEqual(password, expected)) return null;

  return new Response('Authentication required', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="Simpleman dataroom", charset="UTF-8"' },
  });
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

async function allRows(env) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM waitlist ORDER BY created_at DESC, id DESC'
  ).all();
  return results || [];
}

async function allMessages(env) {
  await ensureMessages(env);
  const { results } = await env.DB.prepare(
    'SELECT * FROM messages ORDER BY created_at DESC, id DESC'
  ).all();
  return results || [];
}

async function dataroom(env) {
  const rows = await allRows(env);
  const msgs = await allMessages(env);
  const messages = msgs.length
    ? msgs.map(m => `
      <article class="entry">
        <header>
          <a class="email" href="mailto:${esc(m.email)}">${esc(m.email)}</a>
          <span class="meta">${esc(m.created_at)} UTC${m.country ? ' · ' + esc(m.country) : ''}</span>
          <form method="post" action="/dataroom/delete" onsubmit="return confirm('Delete this message? This cannot be undone.')">
            <input type="hidden" name="table" value="messages"><input type="hidden" name="id" value="${m.id}"><button type="submit">delete</button>
          </form>
        </header>
        <dl>
          <dt>Name</dt><dd>${esc(m.name) || '—'}</dd>
          <dt>Organisation</dt><dd>${esc(m.organisation) || '—'}</dd>
          <dt>Message</dt><dd>${esc(m.message)}</dd>
        </dl>
      </article>`).join('')
    : '<p class="empty">No messages yet.</p>';
  const body = rows.length
    ? rows.map(r => `
      <article class="entry">
        <header>
          <a class="email" href="mailto:${esc(r.email)}">${esc(r.email)}</a>
          <span class="meta">${esc(r.created_at)} UTC${r.country ? ' · ' + esc(r.country) : ''}</span>
          <form method="post" action="/dataroom/delete" onsubmit="return confirm('Delete this submission? This cannot be undone.')">
            <input type="hidden" name="id" value="${r.id}"><button type="submit">delete</button>
          </form>
        </header>
        <dl>
          <dt>Where are you based?</dt><dd>${esc(r.based) || '—'}</dd>
          <dt>What is your institution about?</dt><dd>${esc(r.about) || '—'}</dd>
          <dt>How many people in your team would consume simpleman and in what quantities?</dt><dd>${esc(r.people) || '—'}</dd>
          <dt>Anything else?</dt><dd>${esc(r.anything_else) || '—'}</dd>
        </dl>
      </article>`).join('')
    : '<p class="empty">No submissions yet.</p>';

  const html = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>Simpleman · Dataroom</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Times New Roman', Times, serif; color: #111; background: #fff; padding: 48px 16px 96px; }
  main { max-width: 860px; margin: 0 auto; }
  .top { display: flex; align-items: center; gap: 16px; margin-bottom: 40px; }
  .top img { width: 56px; }
  h1 { font-weight: normal; font-size: 40px; }
  h2 { font-weight: normal; font-size: 26px; margin: 8px 0 16px; }
  .section { margin-bottom: 56px; }
  .bar { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 24px; font-size: 18px; }
  .bar a, button { font: 16px 'Times New Roman', Times, serif; color: #111; background: #fff;
    border: 2px solid #d8d8d8; padding: 4px 14px; text-decoration: none; cursor: pointer; }
  .bar a:hover, button:hover { border-color: #a0a0a0; }
  .entry { border: 2px solid #cfcfcf; background: #f4f4f4; padding: 20px 24px; margin-bottom: 20px; }
  .entry header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px 16px; margin-bottom: 14px; }
  .email { font-size: 21px; color: #111; }
  .meta { color: #888; font-size: 15px; flex: 1; }
  dl { display: grid; gap: 4px; }
  dt { color: #777; font-size: 15px; margin-top: 8px; }
  dd { font-size: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .empty { color: #888; font-size: 18px; }
</style></head>
<body><main>
  <div class="top"><a href="/"><img src="/img/hat.png" alt="Simpleman"></a><h1>Dataroom</h1></div>
  <section class="section">
    <h2>Messages</h2>
    <div class="bar"><span>${msgs.length} message${msgs.length === 1 ? '' : 's'} from the contact page</span></div>
    ${messages}
  </section>
  <section class="section">
    <h2>Waitlist</h2>
    <div class="bar"><span>${rows.length} waitlist submission${rows.length === 1 ? '' : 's'}</span><a href="/dataroom/export.csv">export CSV</a></div>
    ${body}
  </section>
</main></body></html>`;

  return new Response(html, { headers: privateHeaders('text/html; charset=utf-8') });
}

async function exportCsv(env) {
  const rows = await allRows(env);
  const cols = ['id', 'created_at', 'email', 'based', 'about', 'people', 'anything_else', 'country'];
  const cell = v => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const csv = '﻿' + [cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\r\n');
  const headers = privateHeaders('text/csv; charset=utf-8');
  headers['Content-Disposition'] = 'attachment; filename="simpleman-waitlist.csv"';
  return new Response(csv, { headers });
}

async function remove(request, env) {
  const form = await request.formData();
  const id = parseInt(form.get('id'), 10);
  // The table name is chosen from a fixed list, never taken from the request as-is
  const table = form.get('table') === 'messages' ? 'messages' : 'waitlist';
  if (table === 'messages') await ensureMessages(env);
  if (Number.isInteger(id)) await env.DB.prepare('DELETE FROM ' + table + ' WHERE id = ?').bind(id).run();
  return Response.redirect(new URL('/dataroom', request.url).toString(), 303);
}

/* ---------- helpers ---------- */

function privateHeaders(type) {
  return { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
