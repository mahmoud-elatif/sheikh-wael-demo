// سيرفر الشيخ وائل — Express + Neon Postgres (داتابيز منفصلة عن طربوشة)
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const DB = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '2mb' }));

/* ---------- أدوات ---------- */
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const dig = v => String(v || '').replace(/[^\d]/g, '');
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(24).toString('hex');
const ENV_PIN = String(process.env.ADMIN_PIN || '').trim();

function hashPin(pin){
  return crypto.createHash('sha256').update('sw-admin|' + SECRET + '|' + String(pin)).digest('hex');
}
function cookieVal(){
  return crypto.createHmac('sha256', SECRET).update('admin-ok').digest('hex');
}
function readCookie(req, name){
  const raw = req.headers.cookie || '';
  const hit = raw.split(';').map(x => x.trim()).find(x => x.startsWith(name + '='));
  return hit ? decodeURIComponent(hit.slice(name.length + 1)) : '';
}
function isAdmin(req){
  const t = readCookie(req, 'sw_admin');
  return !!t && t === cookieVal();
}

/* أول تشغيل: لو فيه ADMIN_PIN في الإعدادات بنستخدمه، وإلا المحل بيختار PIN من اللوحة */
let pinHash = null;   // كاش بس — الحقيقة في الداتابيز
async function currentPinHash(){
  try{
    const v = await DB.getSetting('admin_pin_hash');
    pinHash = v || null;
    return pinHash;
  }catch(e){ return pinHash; }
}
async function loadPin(){
  const v = await currentPinHash();
  if (!v && ENV_PIN){
    pinHash = hashPin(ENV_PIN);
    try{ await DB.setSetting('admin_pin_hash', pinHash); }catch(e){}
  }
}

/* حد بسيط لمحاولات الدخول */
const TRIES = new Map();
function tooMany(ip){
  const now = Date.now();
  const b = TRIES.get(ip) || { n: 0, t: now };
  if (now - b.t > 300000) { b.n = 0; b.t = now; }
  b.n++; TRIES.set(ip, b);
  return b.n > 12;
}

/* ---------- حالات الأوردر ---------- */
const STATUS_LABEL = DB.STATUS;

/* ---------- API عام ---------- */

/* تسجيل أوردر جديد */
app.post('/api/orders', wrap(async (req, res) => {
  const o = (req.body && req.body.order) || {};
  if (!o.name || !o.phone || !o.addr) return res.status(400).json({ ok: false, error: 'missing_fields' });
  if (!/^01[0125]\d{8}$/.test(dig(o.phone))) return res.status(400).json({ ok: false, error: 'bad_phone' });
  if (!Array.isArray(o.items) || !o.items.length) return res.status(400).json({ ok: false, error: 'empty_cart' });
  const saved = await DB.addOrder(o);
  res.json({ ok: true, id: saved.id, num: saved.num });
}));

/* حالة الأوردر للعميل — رقم الطلب أو الموبايل */
const RL = new Map();
app.get('/api/order-status', wrap(async (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'x';
  const now = Date.now();
  const b = RL.get(ip) || { n: 0, t: now };
  if (now - b.t > 60000) { b.n = 0; b.t = now; }
  b.n++; RL.set(ip, b);
  if (b.n > 40) return res.status(429).json({ ok: false, error: 'too_many' });

  const num = dig(req.query.num);
  const phone = dig(req.query.phone);
  if (!num && !phone) return res.status(400).json({ ok: false, error: 'need_num_or_phone' });

  const hit = await DB.findByNumOrPhone({ num: num || null, phone: phone || null });
  if (!hit) return res.json({ ok: true, found: false });
  res.json({
    ok: true, found: true,
    order: {
      num: hit.id,
      status: hit.status,
      status_label: STATUS_LABEL[hit.status] || hit.status,
      at: hit.at,
      items_count: Array.isArray(hit.items) ? hit.items.reduce((s, i) => s + (Number(i.qty) || 0), 0) : 0,
      total: Number(hit.total) || 0
    }
  });
}));

/* ---------- لوحة الطلبات ---------- */
app.get('/api/admin/state', wrap(async (req, res) => {
  const h = await currentPinHash();
  res.json({ ok: true, needs_setup: !h, authed: isAdmin(req) });
}));

app.post('/api/admin/setup', wrap(async (req, res) => {
  if (await currentPinHash()) return res.status(400).json({ ok: false, error: 'already_set' });
  const pin = dig(req.body && req.body.pin);
  if (pin.length < 4 || pin.length > 10) return res.status(400).json({ ok: false, error: 'pin_length' });
  pinHash = hashPin(pin);
  await DB.setSetting('admin_pin_hash', pinHash);
  res.setHeader('Set-Cookie', 'sw_admin=' + cookieVal() + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000');
  res.json({ ok: true });
}));

app.post('/api/admin/login', wrap(async (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'x';
  if (tooMany(ip)) return res.status(429).json({ ok: false, error: 'too_many' });
  const cur = await currentPinHash();
  if (!cur) return res.status(409).json({ ok: false, error: 'needs_setup' });
  const pin = dig(req.body && req.body.pin);
  if (!pin || hashPin(pin) !== cur) return res.status(401).json({ ok: false, error: 'bad_pin' });
  res.setHeader('Set-Cookie', 'sw_admin=' + cookieVal() + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000');
  res.json({ ok: true });
}));

app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'sw_admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/admin/orders', wrap(async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const orders = await DB.listOrders(300);
  const counts = await DB.counts();
  res.json({ ok: true, orders, counts, labels: STATUS_LABEL });
}));

app.post('/api/admin/status', wrap(async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const { id, status } = req.body || {};
  const o = await DB.setStatus(id, status);
  if (!o) return res.status(404).json({ ok: false, error: 'not_found' });
  res.json({ ok: true, order: o });
}));

app.post('/api/admin/delete', wrap(async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const ok = await DB.deleteOrder(req.body && req.body.id);
  res.json({ ok });
}));

/* نسخة احتياطية JSON لكل الأوردرات */
app.get('/api/admin/backup', wrap(async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const orders = await DB.listOrders(5000);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="sheikh-wael-orders-' + new Date().toISOString().slice(0, 10) + '.json"');
  res.send(JSON.stringify({ site: 'sheikh-wael', at: new Date().toISOString(), count: orders.length, orders }, null, 2));
}));

/* ---------- الصفحات ---------- */
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: 0 }));

app.get('/api/health', wrap(async (req, res) => {
  const c = await DB.counts();
  res.json({ ok: true, site: 'sheikh-wael', orders: c.all, statuses: c });
}));

/* ---------- أخطاء ---------- */
app.use((err, req, res, next) => {
  console.error('ERR', req.method, req.path, err && err.message);
  if (req.path.startsWith('/api/')) return res.status(500).json({ ok: false, error: 'server_error' });
  res.status(500).send('server_error');
});

/* ---------- تشغيل ---------- */
async function boot(){
  try{
    await DB.ensureSchema();
    await loadPin();
    console.log('schema ready');
  }catch(e){
    console.error('schema error', e.message);
  }
  app.listen(PORT, () => console.log('sheikh-wael listening on ' + PORT));
}
boot();

process.on('unhandledRejection', e => console.error('unhandled', e && e.message));
