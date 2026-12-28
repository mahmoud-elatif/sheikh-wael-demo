// داتابيز الشيخ وائل — Neon Postgres (مشروع منفصل تمامًا عن طربوشة)
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('sslmode=require')
    ? { rejectUnauthorized: false }
    : (process.env.DATABASE_URL ? { rejectUnauthorized: false } : false),
  max: 4
});

const STATUS = {
  new:  'قيد التحضير',
  prep: 'قيد التجهيز',
  done: 'تم الانتهاء'
};

async function ensureSchema(){
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id          bigserial PRIMARY KEY,
      at          timestamptz NOT NULL DEFAULT now(),
      name        text NOT NULL,
      phone       text NOT NULL,
      addr        text NOT NULL,
      items       jsonb NOT NULL,
      total       numeric(10,2) NOT NULL DEFAULT 0,
      status      text NOT NULL DEFAULT 'new',
      updated_at  timestamptz NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key   text PRIMARY KEY,
      value text NOT NULL
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS orders_phone_idx ON orders (phone)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS orders_at_idx ON orders (at DESC)`);
}

async function getSetting(key){
  const r = await pool.query(`SELECT value FROM settings WHERE key = $1`, [key]);
  return r.rows[0] ? r.rows[0].value : null;
}
async function setSetting(key, value){
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1,$2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, value]
  );
}

async function addOrder(o){
  const items = Array.isArray(o.items) ? o.items : [];
  const total = Number(o.total) || items.reduce((s, it) => s + (Number(it.price) || 0) * (Number(it.qty) || 0), 0);
  const r = await pool.query(
    `INSERT INTO orders (name, phone, addr, items, total, status)
     VALUES ($1,$2,$3,$4,$5,'new') RETURNING id, at`,
    [String(o.name || '').slice(0, 60), String(o.phone || '').slice(0, 20), String(o.addr || '').slice(0, 300), JSON.stringify(items), total]
  );
  return { id: r.rows[0].id, num: r.rows[0].id, at: r.rows[0].at };
}

async function findByNumOrPhone({ num, phone }){
  const r = num
    ? await pool.query(`SELECT * FROM orders WHERE id = $1 LIMIT 1`, [Number(num)])
    : await pool.query(`SELECT * FROM orders WHERE phone = $1 ORDER BY id DESC LIMIT 1`, [String(phone || '')]);
  return r.rows[0] || null;
}

async function listOrders(limit = 200){
  const r = await pool.query(`SELECT * FROM orders ORDER BY id DESC LIMIT $1`, [limit]);
  return r.rows;
}

async function setStatus(id, status){
  if (!STATUS[status]) throw new Error('bad_status');
  const r = await pool.query(`UPDATE orders SET status = $2, updated_at = now() WHERE id = $1 RETURNING *`, [Number(id), status]);
  return r.rows[0] || null;
}

async function deleteOrder(id){
  const r = await pool.query(`DELETE FROM orders WHERE id = $1 RETURNING id`, [Number(id)]);
  return !!r.rowCount;
}

async function counts(){
  const r = await pool.query(`SELECT status, count(*)::int AS n FROM orders GROUP BY status`);
  const out = { new: 0, prep: 0, done: 0, all: 0 };
  r.rows.forEach(x => { out[x.status] = x.n; out.all += x.n; });
  return out;
}

module.exports = { pool, STATUS, ensureSchema, getSetting, setSetting, addOrder, findByNumOrPhone, listOrders, setStatus, deleteOrder, counts };
