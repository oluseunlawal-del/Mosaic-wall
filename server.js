// Mosaic Wall Studio server — no external dependencies.
// Storage: plain files under DATA_DIR (mount a persistent disk there in production).
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 10000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me';
const PUB = path.join(__dirname, 'public');

const events = new Map(); // id -> {meta, cells}

// ---------- storage ----------
const evDir = id => path.join(DATA, 'events', id);
async function loadAll() {
  await fsp.mkdir(path.join(DATA, 'events'), { recursive: true });
  for (const id of await fsp.readdir(path.join(DATA, 'events'))) {
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(evDir(id), 'meta.json'), 'utf8'));
      let cells = [];
      try { cells = JSON.parse(await fsp.readFile(path.join(evDir(id), 'cells.json'), 'utf8')); } catch (e) {}
      if (cells.length !== meta.cols * meta.rows) cells = Array(meta.cols * meta.rows).fill(null);
      events.set(id, { meta, cells });
    } catch (e) { console.error('skip event', id, e.message); }
  }
}
const writeQ = new Map();
function persist(id) { // serialise writes per event
  const ev = events.get(id); if (!ev) return;
  const p = (writeQ.get(id) || Promise.resolve()).then(async () => {
    await fsp.mkdir(evDir(id), { recursive: true });
    await atomicWrite(path.join(evDir(id), 'meta.json'), JSON.stringify(ev.meta));
    await atomicWrite(path.join(evDir(id), 'cells.json'), JSON.stringify(ev.cells));
  }).catch(e => console.error('persist', e));
  writeQ.set(id, p); return p;
}
async function atomicWrite(f, s) { const t = f + '.tmp'; await fsp.writeFile(t, s); await fsp.rename(t, f); }

// ---------- helpers ----------
function send(res, code, body, type = 'application/json', extra = {}) {
  const b = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra }); res.end(b);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch (e) { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
// ---------- accounts: the owner (ADMIN_KEY) and regional partners ----------
let partners = []; // {id, name, region, split, active, hash, created}
const PFILE = () => path.join(DATA, 'partners.json');
const sha = k => crypto.createHash('sha256').update(String(k)).digest('hex');
async function loadPartners() { try { partners = JSON.parse(await fsp.readFile(PFILE(), 'utf8')); } catch (e) { partners = []; } }
const savePartners = () => atomicWrite(PFILE(), JSON.stringify(partners));
const newKey = () => 'P-' + crypto.randomBytes(7).toString('base64url');
function who(req) {
  const k = req.headers['x-admin-key'] || '';
  if (!k) return null;
  if (k.length === ADMIN_KEY.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(ADMIN_KEY))) return { role: 'owner', name: 'Owner' };
  const h = sha(k), pt = partners.find(x => x.active && x.hash === h);
  return pt ? { role: 'partner', id: pt.id, name: pt.name } : null;
}
const canAccess = (u, ev) => u && (u.role === 'owner' || ev.meta.partner === u.id);
const isAdmin = req => !!who(req);
const publicPartner = x => ({ id: x.id, name: x.name, region: x.region, split: x.split, active: x.active, created: x.created });

function jpegFromDataURL(s) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(s || '');
  if (!m) return null; const b = Buffer.from(m[1], 'base64');
  return b[0] === 0xff && b[1] === 0xd8 ? b : null;
}
const clampInt = (v, lo, hi, d) => { v = parseInt(v, 10); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
const clampNum = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
function rowName(r) { let s = ''; r++; while (r > 0) { const m = (r - 1) % 26; s = String.fromCharCode(65 + m) + s; r = Math.floor((r - 1) / 26); } return s; }
const label = (i, cols, style) => style === 'rc' ? `R${Math.floor(i / cols) + 1}/C${i % cols + 1}` : rowName(Math.floor(i / cols)) + (i % cols + 1);
function publicMeta(m) { const { id, name, cols, rows, mm, shift, tint, colors, open, v, board, labels } = m; return { id, name, cols, rows, mm, shift, tint, colors, open, v, board: board || 'faint', labels: labels || 'grid' }; }
const money = m => ({ partner: m.partner || null, date: m.date || '', price: m.price || 0, costs: m.costs || 0 });
function publicCells(cells) { return cells.map((c, i) => c ? { i, n: c.name, t: c.t, p: c.printed, m: c.m, f: c.fill || false, by: c.by } : null).filter(Boolean); }

// simple per-IP rate limit for guest uploads
const hits = new Map();
function limited(ip) {
  const now = Date.now(), h = (hits.get(ip) || []).filter(t => now - t < 60000);
  h.push(now); hits.set(ip, h); return h.length > 120;
}

// ---------- spot assignment (synchronous => atomic in Node) ----------
function assign(ev, mean) {
  const { colors } = ev.meta; const empty = [];
  ev.cells.forEach((c, i) => { if (!c) empty.push(i); });
  if (!empty.length) return -1;
  const d = t => { const rm = (t[0] + mean[0]) / 2, dr = t[0] - mean[0], dg = t[1] - mean[1], db = t[2] - mean[2]; return (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db; };
  const sc = empty.map(i => [d(colors[i]), i]).sort((a, b) => a[0] - b[0]);
  return sc[Math.floor(Math.random() * Math.min(3, sc.length))][1];
}

// ---------- static ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
async function serveFile(res, file) {
  try { const b = await fsp.readFile(path.join(PUB, file)); send(res, 200, b, MIME[path.extname(file)] || 'application/octet-stream', { 'Cache-Control': 'no-cache' }); }
  catch (e) { send(res, 404, 'Not found', 'text/plain'); }
}

// ---------- routes ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x'); const p = url.pathname; const M = req.method;
  let m;
  if (p === '/' || p === '/admin') return serveFile(res, 'admin.html');
  if (/^\/e\/[\w-]+$/.test(p)) return serveFile(res, 'guest.html');
  if (/^\/w\/[\w-]+$/.test(p)) return serveFile(res, 'wall.html');
  if (p === '/common.js') return serveFile(res, 'common.js');
  if (p === '/api/health') return send(res, 200, { ok: true });

  if (p === '/api/login' && M === 'POST') { const u = who(req); return send(res, u ? 200 : 401, u ? { ok: true, ...u } : { error: 'That key is not right.' }); }

  // ---------- partners (owner only) ----------
  if (p === '/api/partners' || p.startsWith('/api/partners/')) {
    const u = who(req); if (!u) return send(res, 401, { error: 'Sign in first' });
    if (M === 'GET' && p === '/api/partners') return send(res, 200, u.role === 'owner' ? partners.map(publicPartner) : partners.filter(x => x.id === u.id).map(publicPartner));
    if (u.role !== 'owner') return send(res, 403, { error: 'Owner only' });
    const b = await readBody(req, 20000);
    if (M === 'POST' && p === '/api/partners') {
      const key = newKey(), x = { id: crypto.randomBytes(4).toString('hex'), name: String(b.name || '').slice(0, 80) || 'Partner', region: String(b.region || '').slice(0, 80), split: clampNum(b.split, 0, 100, 50), active: true, hash: sha(key), created: Date.now() };
      partners.push(x); await savePartners(); return send(res, 200, { ...publicPartner(x), key });
    }
    const m2 = /^\/api\/partners\/([\w-]+)$/.exec(p), x = m2 && partners.find(q => q.id === m2[1]);
    if (!x) return send(res, 404, { error: 'Partner not found' });
    if (M === 'POST') {
      if (b.name !== undefined) x.name = String(b.name).slice(0, 80) || x.name;
      if (b.region !== undefined) x.region = String(b.region).slice(0, 80);
      if (b.split !== undefined) x.split = clampNum(b.split, 0, 100, x.split);
      if (b.active !== undefined) x.active = !!b.active;
      let key; if (b.resetKey) { key = newKey(); x.hash = sha(key); }
      await savePartners(); return send(res, 200, { ...publicPartner(x), key });
    }
  }

  // ---------- monthly statement ----------
  if (p === '/api/statement' && M === 'GET') {
    const u = who(req); if (!u) return send(res, 401, { error: 'Sign in first' });
    const month = /^\d{4}-\d{2}$/.test(url.searchParams.get('month') || '') ? url.searchParams.get('month') : new Date().toISOString().slice(0, 7);
    const rows = [];
    for (const e of events.values()) {
      const m = e.meta; if (!canAccess(u, e) || !(m.date || '').startsWith(month)) continue;
      const pt = partners.find(q => q.id === m.partner), split = pt ? pt.split : 0, net = Math.max(0, (m.price || 0) - (m.costs || 0));
      const ps = Math.round(net * split) / 100;
      rows.push({ id: m.id, name: m.name, date: m.date, partner: pt ? pt.name : null, partnerId: m.partner || null, price: m.price || 0, costs: m.costs || 0, net, split, partnerShare: ps, ownerShare: Math.round((net - ps) * 100) / 100, tiles: e.cells.filter(Boolean).length });
    }
    rows.sort((a, b) => a.date.localeCompare(b.date));
    return send(res, 200, { month, role: u.role, rows });
  }


  if (p === '/api/events') {
    const u = who(req); if (!u) return send(res, 401, { error: 'Sign in first' });
    if (M === 'GET') return send(res, 200, [...events.values()].filter(e => canAccess(u, e)).map(e => { const pt = partners.find(q => q.id === e.meta.partner); return { ...publicMeta(e.meta), ...money(e.meta), partnerName: pt ? pt.name : null, filled: e.cells.filter(Boolean).length, created: e.meta.created }; }).sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.created - a.created));
    if (M === 'POST') {
      const b = await readBody(req, 8e6);
      const id = b.id && events.has(b.id) ? b.id : crypto.randomBytes(4).toString('hex');
      const old = events.get(id);
      if (old && !canAccess(u, old)) return send(res, 403, { error: 'Not your event' });
      const partner = u.role === 'partner' ? u.id : (b.partner && partners.some(q => q.id === b.partner) ? b.partner : null);
      const cols = clampInt(b.cols, 4, 100, 30), rows = clampInt(b.rows, 4, 100, 20);
      const colors = Array.isArray(b.colors) && b.colors.length === cols * rows ? b.colors.map(c => [0, 1, 2].map(k => clampInt(c[k], 0, 255, 0))) : null;
      const meta = {
        id, created: old ? old.meta.created : Date.now(),
        name: String(b.name || 'Untitled event').slice(0, 120),
        cols, rows, mm: clampInt(b.mm, 10, 200, 50),
        shift: clampNum(b.shift, 0, 1, .8), tint: clampNum(b.tint, 0, .9, .5),
        open: b.open !== false, partner, date: /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : (old ? old.meta.date || '' : ''), price: clampNum(b.price, 0, 100000, old ? old.meta.price || 0 : 0), costs: clampNum(b.costs, 0, 100000, old ? old.meta.costs || 0 : 0), board: b.board === 'dark' ? 'dark' : 'faint', labels: b.labels === 'rc' ? 'rc' : 'grid', colors: colors || (old ? old.meta.colors : []), v: (old ? old.meta.v || 0 : 0)
      };
      let cells = old ? old.cells : Array(cols * rows).fill(null);
      const tgt = b.target ? jpegFromDataURL(b.target) : null;
      const gridChanged = old && (old.meta.cols !== cols || old.meta.rows !== rows);
      if (tgt || gridChanged || !old) {
        if (old && (tgt || gridChanged)) await fsp.rm(path.join(evDir(id), 'tiles'), { recursive: true, force: true });
        cells = Array(cols * rows).fill(null); meta.v++;
      }
      if (meta.colors.length !== cols * rows) return send(res, 400, { error: 'Main picture colours missing — load the picture again.' });
      await fsp.mkdir(path.join(evDir(id), 'tiles'), { recursive: true });
      if (tgt) await fsp.writeFile(path.join(evDir(id), 'target.jpg'), tgt);
      events.set(id, { meta, cells }); await persist(id);
      return send(res, 200, { ...publicMeta(meta), ...money(meta) });
    }
  }

  if ((m = /^\/api\/events\/([\w-]+)(\/.*)?$/.exec(p))) {
    const id = m[1], rest = m[2] || '', ev = events.get(id);
    if (!ev) return send(res, 404, { error: 'Event not found' });
    const u = who(req), mine = canAccess(u, ev);
    if (!rest && M === 'GET') return send(res, 200, mine ? { ...publicMeta(ev.meta), ...money(ev.meta) } : publicMeta(ev.meta));
    if (!rest && M === 'DELETE') {
      if (!mine) return send(res, 401, { error: 'Not your event' });
      events.delete(id); await (writeQ.get(id) || Promise.resolve()); await fsp.rm(evDir(id), { recursive: true, force: true });
      return send(res, 200, { ok: true });
    }
    if (rest === '/target' && M === 'GET') {
      try { return send(res, 200, await fsp.readFile(path.join(evDir(id), 'target.jpg')), 'image/jpeg', { 'Cache-Control': 'public, max-age=300' }); }
      catch (e) { return send(res, 404, { error: 'No picture' }); }
    }
    if (rest === '/cells' && M === 'GET') return send(res, 200, { v: ev.meta.v, filled: ev.cells.filter(Boolean).length, total: ev.cells.length, cells: publicCells(ev.cells) });

    if (rest === '/photos' && M === 'POST') {
      const admin = mine;
      if (!ev.meta.open && !admin) return send(res, 403, { error: 'Uploads are closed for this event.' });
      const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      if (!admin && limited(ip)) return send(res, 429, { error: 'Too many photos at once — please wait a minute.' });
      let b; try { b = await readBody(req, 400000); } catch (e) { return send(res, 413, { error: 'Photo too large' }); }
      const img = jpegFromDataURL(b.img);
      if (!img) return send(res, 400, { error: 'Photo must be a JPEG' });
      const mean = Array.isArray(b.mean) ? [0, 1, 2].map(k => clampNum(b.mean[k], 0, 255, 128)) : null;
      if (!mean) return send(res, 400, { error: 'Missing colour' });
      const i = assign(ev, mean);
      if (i < 0) return send(res, 409, { error: 'The mosaic is full!' });
      ev.cells[i] = { name: String(b.name || '').slice(0, 60), t: Date.now(), printed: false, m: mean.map(Math.round), by: admin ? 'booth' : 'guest' };
      await fsp.writeFile(path.join(evDir(id), 'tiles', i + '.jpg'), img);
      await persist(id);
      return send(res, 200, { i, label: label(i, ev.meta.cols, ev.meta.labels), color: ev.meta.colors[i], m: ev.cells[i].m, v: ev.meta.v });
    }
    if ((m = /^\/tiles\/(\d+)$/.exec(rest)) && M === 'GET') {
      const i = +m[1]; if (!ev.cells[i] || ev.cells[i].fill) return send(res, 404, { error: 'No tile' });
      try { return send(res, 200, await fsp.readFile(path.join(evDir(id), 'tiles', i + '.jpg')), 'image/jpeg', { 'Cache-Control': 'private, max-age=60' }); }
      catch (e) { return send(res, 404, { error: 'No tile' }); }
    }
    // owner / this event's partner only below
    if (!mine) return send(res, 401, { error: 'Not your event' });
    if ((m = /^\/cells\/(\d+)\/printed$/.exec(rest)) && M === 'POST') {
      const i = +m[1]; if (ev.cells[i]) { ev.cells[i].printed = true; await persist(id); } return send(res, 200, { ok: true });
    }
    if ((m = /^\/cells\/(\d+)$/.exec(rest)) && M === 'DELETE') {
      const i = +m[1]; ev.cells[i] = null; await fsp.rm(path.join(evDir(id), 'tiles', i + '.jpg'), { force: true }); await persist(id);
      return send(res, 200, { ok: true });
    }
    if (rest === '/fill' && M === 'POST') {
      let n = 0; ev.cells.forEach((c, i) => { if (!c) { ev.cells[i] = { name: '(colour fill)', t: Date.now(), printed: false, m: ev.meta.colors[i], fill: true }; n++; } });
      await persist(id); return send(res, 200, { filled: n });
    }
  }
  send(res, 404, { error: 'Not found' });
}

Promise.all([loadAll(), loadPartners()]).then(() => {
  http.createServer((req, res) => handle(req, res).catch(e => { console.error(e); try { send(res, 500, { error: 'Server error' }); } catch (_) {} }))
    .listen(PORT, () => console.log(`Mosaic Wall Studio on :${PORT} (data: ${DATA})`));
  if (ADMIN_KEY === 'change-me') console.warn('WARNING: set ADMIN_KEY');
});
