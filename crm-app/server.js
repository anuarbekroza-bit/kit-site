'use strict';
// CRM «Кит» — сервер. Только встроенные модули Node.js.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db, tx, migrate, seedDemo, isDemo, DB_PATH } = require('./db');
const wa = require('./whatsapp');
const chats = require('./chats');
const tg = require('./tg');
const ai = require('./ai');
const responder = require('./responder');
const guard = require('./loginguard').create(db);
const tfa = require('./twofa').create(db, process.env.CRM_SECRET_KEY, 'CRM Кит');
const devs = require('./devices').create(db);
// журнал просмотров карточек клиентов: кто, когда, какого клиента, с какого адреса. Видит только владелец.
db.exec(`CREATE TABLE IF NOT EXISTS client_views (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, user_id INTEGER NOT NULL, user_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '', client_id INTEGER NOT NULL, via TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '');
  CREATE INDEX IF NOT EXISTS client_views_at ON client_views(at);
  CREATE INDEX IF NOT EXISTS client_views_uc ON client_views(user_id, client_id, at);`);
function logView(user, clientId, via, ip) {
  if (!clientId) return;
  // чат обновляется каждые 3 секунды — одну и ту же карточку одного сотрудника пишем не чаще раза в 10 минут
  const recent = db.prepare('SELECT 1 FROM client_views WHERE user_id = ? AND client_id = ? AND at > ?').get(user.id, clientId, Date.now() - 10 * 60e3);
  if (recent) return;
  db.prepare('INSERT INTO client_views (at, user_id, user_name, role, client_id, via, ip) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(Date.now(), user.id, String(user.name || ''), user.role, clientId, via, String(ip || '').slice(0, 64));
}
const devCookie = (t, maxAge) => `crm_dev=${t}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
// связь с ботом сервера (он живёт в приложении сайта на этом же сервере)
async function kitInternal(method, p, body) {
  const r = await fetch((process.env.KIT_INTERNAL_URL || 'http://127.0.0.1:3000') + p, { method, headers: { 'content-type': 'application/json', 'x-internal-token': process.env.INTERNAL_TOKEN || '' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'бот сервера ответил ' + r.status);
  return j;
}
function internalOk(req) {
  const want = Buffer.from(String(process.env.INTERNAL_TOKEN || ''));
  const got = Buffer.from(String(req.headers['x-internal-token'] || ''));
  const local = !req.headers['x-real-ip'] && !req.headers['x-forwarded-for'] && /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress || '');
  return local && want.length >= 32 && got.length === want.length && crypto.timingSafeEqual(got, want);
}
const addCookies = (res, ...c) => res.setHeader('Set-Cookie', [res.getHeader('Set-Cookie') || [], ...c].flat());
// пароль и код верны. Знакомое устройство → вход + уведомление в Telegram; новое → ждём «Это я» владельца
async function afterSecond(req, res, u, ip) {
  const ua = req.headers['user-agent'] || '';
  const info = { app: 'crm', login: u.login || u.name, role: ROLE_NAMES[u.role], ua, ip, user_id: u.id };
  if (devs.check(u.id, parseCookies(req).crm_dev)) {
    startSession(res, u.id); addCookies(res, pendingCookie('', 0));
    console.log(new Date().toISOString(), 'Вход: ' + info.login + ' (знакомое устройство, ' + ip + ')');
    kitInternal('POST', '/internal/login-alert', info).catch((e) => console.error('уведомление о входе:', e.message));
    return {};
  }
  let j;
  try { j = await kitInternal('POST', '/internal/login-alert', { ...info, need_approval: true }); }
  catch (e) { console.error('запрос подтверждения:', e.message); fail(503, 'Не удалось отправить подтверждение в Telegram. Попробуйте через минуту.'); }
  console.log(new Date().toISOString(), 'Вход: ' + info.login + ' с нового устройства — ждёт подтверждения (' + ip + ')');
  res.setHeader('Set-Cookie', pendingCookie(tfa.pending.create(u.id, 'device', ip, ua, 10, j.rid), 600));
  return { device: 'wait', sent: j.sent };
}

const PORT = Number(process.env.PORT || 3100);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://crm.r-agent.kz';
const TZ = process.env.CRM_TZ_OFFSET || '+5 hours'; // Казахстан, UTC+5
const VERSION = '0.1.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_DAYS = 14;

migrate();
if (process.env.CRM_SEED_DEMO !== '0') seedDemo();
require('./ai').init();

// ---------- помощники ----------
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');

function hashSecret(secret) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
function checkSecret(secret, stored) {
  if (!stored || typeof secret !== 'string') return false;
  const [kind, saltB64, keyB64] = stored.split('$');
  if (kind !== 'scrypt') return false;
  const key = crypto.scryptSync(secret, Buffer.from(saltB64, 'base64'), 32, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(keyB64, 'base64');
  return want.length === key.length && crypto.timingSafeEqual(want, key);
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

function int(v, name, { min = 0, max = 1e9 } = {}) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) fail(400, `Неверное значение: ${name}`);
  return n;
}
function str(v, name, { max = 200, required = true } = {}) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') fail(400, `Неверное значение: ${name}`);
  v = v.trim();
  if (required && !v) fail(400, `Заполните поле: ${name}`);
  if (v.length > max) fail(400, `Слишком длинно: ${name}`);
  return v;
}

// ---------- роли и права ----------
const ROLE_NAMES = { seller: 'продавец', manager: 'руководитель', owner: 'владелец', dev: 'разработчик' };
const CAN = {
  sell: ['seller', 'manager', 'owner'],
  viewCost: ['manager', 'owner'],
  editProducts: ['manager', 'owner'],
  receive: ['manager', 'owner'],
  reportsAll: ['manager', 'owner'],
  bigDiscount: ['manager', 'owner'],
  refundAny: ['manager', 'owner'],
  staff: ['owner'],
  system: ['owner', 'dev'],
  whatsapp: ['manager', 'owner'],
  chats: ['seller', 'manager', 'owner'],
  chatsAll: ['manager', 'owner'],
  tgConfig: ['owner'],
  aiBrain: ['manager', 'owner']
};
const can = (user, action) => !!user && CAN[action].includes(user.role);
const need = (user, action) => { if (!can(user, action)) fail(403, 'Нет доступа'); };
function permsOf(user) {
  const out = {};
  for (const k of Object.keys(CAN)) out[k] = can(user, k);
  return out;
}

// ---------- защита от подбора: лимиты по адресу, логину и общий — в loginguard.js (хранятся в базе) ----------

// ---------- сессии ----------
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function currentUser(req) {
  const token = parseCookies(req).crm_s;
  if (!token) return null;
  const row = db.prepare(`SELECT u.id, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > datetime('now') AND u.active = 1`).get(sha256(token));
  return row || null;
}
function startSession(res, userId) {
  const token = newToken();
  db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+${SESSION_DAYS} days'))`)
    .run(sha256(token), userId);
  res.setHeader('Set-Cookie', `crm_s=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`);
}
// второй шаг входа: пароль верный → код Google Authenticator (или его настройка)
const pendingCookie = (token, maxAge) => `crm_2fa=${token}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
function beginSecondStep(req, res, userId, ip) {
  const kind = tfa.isEnabled(userId) ? 'verify' : 'enroll';
  const pt = tfa.pending.create(userId, kind, ip, req.headers['user-agent']);
  res.setHeader('Set-Cookie', pendingCookie(pt, 600));
  return send(res, 200, { ok: true, step: kind === 'verify' ? '2fa' : 'enroll' });
}
function endSession(req, res) {
  const token = parseCookies(req).crm_s;
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  res.setHeader('Set-Cookie', 'crm_s=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
}

// ---------- товары ----------
function loadProducts(user, { q = '', cat = 0, includeInactive = false } = {}) {
  const where = [];
  const args = [];
  if (!includeInactive) where.push('p.active = 1');
  if (cat) { where.push('p.category_id = ?'); args.push(cat); }
  if (q) {
    where.push(`(p.name LIKE ? OR p.sku LIKE ? OR p.id IN (SELECT product_id FROM variants WHERE barcode = ?))`);
    args.push(`%${q}%`, `%${q}%`, q);
  }
  const rows = db.prepare(`SELECT p.*, c.name AS category FROM products p LEFT JOIN categories c ON c.id = p.category_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY p.name`).all(...args);
  const vstmt = db.prepare('SELECT id, size, stock, barcode FROM variants WHERE product_id = ? ORDER BY sort, id');
  const showCost = can(user, 'viewCost');
  return rows.map((p) => {
    const variants = vstmt.all(p.id);
    return {
      id: p.id, name: p.name, sku: p.sku, color: p.color, category_id: p.category_id, category: p.category,
      price: p.price, cost: showCost ? p.cost : undefined, low_stock: p.low_stock, active: !!p.active,
      variants, stock: variants.reduce((a, v) => a + v.stock, 0)
    };
  });
}

function saveProduct(user, body, id) {
  need(user, 'editProducts');
  const name = str(body.name, 'Название');
  const sku = str(body.sku, 'Артикул', { required: false, max: 60 });
  const color = str(body.color, 'Цвет', { required: false, max: 60 });
  const price = int(body.price, 'Цена продажи');
  const cost = int(body.cost ?? 0, 'Закупочная цена');
  const low = int(body.low_stock ?? 1, 'Порог «заканчивается»', { max: 1000 });
  let categoryId = null;
  if (body.category) {
    const cname = str(body.category, 'Категория', { max: 60 });
    db.prepare('INSERT INTO categories (name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(cname);
    categoryId = db.prepare('SELECT id FROM categories WHERE name = ?').get(cname).id;
  }
  const sizes = Array.isArray(body.sizes) ? body.sizes.map((s) => str(String(s), 'Размер', { max: 20 })) : [];
  return tx(() => {
    let pid = id;
    if (pid) {
      if (!db.prepare('SELECT id FROM products WHERE id = ?').get(pid)) fail(404, 'Товар не найден');
      db.prepare('UPDATE products SET name=?, sku=?, color=?, category_id=?, price=?, cost=?, low_stock=?, active=? WHERE id=?')
        .run(name, sku, color, categoryId, price, cost, low, body.active === false ? 0 : 1, pid);
    } else {
      pid = Number(db.prepare('INSERT INTO products (name, sku, color, category_id, price, cost, low_stock) VALUES (?,?,?,?,?,?,?)')
        .run(name, sku, color, categoryId, price, cost, low).lastInsertRowid);
    }
    let sort = db.prepare('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM variants WHERE product_id = ?').get(pid).s;
    for (const size of sizes) {
      db.prepare('INSERT INTO variants (product_id, size, stock, sort) VALUES (?, ?, 0, ?) ON CONFLICT(product_id, size) DO NOTHING')
        .run(pid, size, sort++);
    }
    return pid;
  });
}

function adjustStock(user, variantId, newStock, note) {
  need(user, 'editProducts');
  const v = db.prepare('SELECT id, stock FROM variants WHERE id = ?').get(variantId);
  if (!v) fail(404, 'Размер не найден');
  const delta = newStock - v.stock;
  if (delta === 0) return;
  tx(() => {
    db.prepare('UPDATE variants SET stock = ? WHERE id = ?').run(newStock, variantId);
    db.prepare('INSERT INTO stock_moves (variant_id, delta, reason, user_id) VALUES (?, ?, ?, ?)')
      .run(variantId, delta, 'correction' + (note ? ': ' + note : ''), user.id);
  });
}

// ---------- продажи ----------
function createSale(user, body) {
  need(user, 'sell');
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length || items.length > 100) fail(400, 'Чек пустой');
  const payment = ['kaspi', 'card', 'cash'].includes(body.payment) ? body.payment : fail(400, 'Выберите способ оплаты');
  const discount = int(body.discount ?? 0, 'Скидка');
  return tx(() => {
    let subtotal = 0;
    const lines = items.map((it) => {
      const vid = int(it.variant_id, 'товар', { min: 1 });
      const qty = int(it.qty, 'количество', { min: 1, max: 999 });
      const v = db.prepare(`SELECT v.id, v.size, v.stock, p.id AS pid, p.name, p.price, p.cost, p.active
        FROM variants v JOIN products p ON p.id = v.product_id WHERE v.id = ?`).get(vid);
      if (!v || !v.active) fail(400, 'Товар не найден');
      if (v.stock < qty) fail(409, `Не хватает на складе: ${v.name}, ${v.size} (есть ${v.stock})`);
      subtotal += v.price * qty;
      return { v, qty };
    });
    if (discount > subtotal) fail(400, 'Скидка больше суммы чека');
    if (discount > subtotal * 0.1 && !can(user, 'bigDiscount')) fail(403, 'Скидку больше 10% даёт руководитель');
    const total = subtotal - discount;
    const saleId = Number(db.prepare('INSERT INTO sales (user_id, subtotal, discount, total, payment) VALUES (?, ?, ?, ?, ?)')
      .run(user.id, subtotal, discount, total, payment).lastInsertRowid);
    for (const { v, qty } of lines) {
      db.prepare('INSERT INTO sale_items (sale_id, variant_id, product_id, name, size, qty, price, cost) VALUES (?,?,?,?,?,?,?,?)')
        .run(saleId, v.id, v.pid, v.name, v.size, qty, v.price, v.cost);
      db.prepare('UPDATE variants SET stock = stock - ? WHERE id = ?').run(qty, v.id);
      db.prepare('INSERT INTO stock_moves (variant_id, delta, reason, ref_id, user_id) VALUES (?, ?, ?, ?, ?)')
        .run(v.id, -qty, 'sale', saleId, user.id);
    }
    return { id: saleId, total };
  });
}

function refundSale(user, saleId) {
  need(user, 'sell');
  return tx(() => {
    const s = db.prepare(`SELECT *, date(created_at, '${TZ}') AS day, date('now', '${TZ}') AS today FROM sales WHERE id = ?`).get(saleId);
    if (!s) fail(404, 'Чек не найден');
    if (s.status === 'refunded') fail(409, 'Возврат уже оформлен');
    if (!can(user, 'refundAny') && (s.user_id !== user.id || s.day !== s.today)) {
      fail(403, 'Продавец оформляет возврат только своих чеков за сегодня');
    }
    db.prepare("UPDATE sales SET status = 'refunded', refunded_at = datetime('now'), refunded_by = ? WHERE id = ?").run(user.id, saleId);
    for (const it of db.prepare('SELECT variant_id, qty FROM sale_items WHERE sale_id = ?').all(saleId)) {
      db.prepare('UPDATE variants SET stock = stock + ? WHERE id = ?').run(it.qty, it.variant_id);
      db.prepare('INSERT INTO stock_moves (variant_id, delta, reason, ref_id, user_id) VALUES (?, ?, ?, ?, ?)')
        .run(it.variant_id, it.qty, 'refund', saleId, user.id);
    }
  });
}

function listSales(user, day) {
  const args = [day];
  let own = '';
  if (!can(user, 'reportsAll')) { own = 'AND s.user_id = ?'; args.push(user.id); }
  const sales = db.prepare(`SELECT s.id, s.total, s.discount, s.payment, s.status, u.name AS seller,
      strftime('%H:%M', s.created_at, '${TZ}') AS time
    FROM sales s JOIN users u ON u.id = s.user_id
    WHERE date(s.created_at, '${TZ}') = ? ${own} ORDER BY s.id DESC`).all(...args);
  const istmt = db.prepare('SELECT name, size, qty, price FROM sale_items WHERE sale_id = ?');
  return sales.map((s) => ({ ...s, items: istmt.all(s.id) }));
}

// ---------- приход ----------
function createReceipt(user, body) {
  need(user, 'receive');
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length || items.length > 300) fail(400, 'Добавьте товары в приход');
  const docNumber = str(body.doc_number, '№ накладной', { required: false, max: 40 });
  const docDate = str(body.doc_date, 'Дата', { required: false, max: 20 });
  return tx(() => {
    let supplierId = null;
    if (body.supplier) {
      const sname = str(body.supplier, 'Поставщик', { max: 100 });
      db.prepare('INSERT INTO suppliers (name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(sname);
      supplierId = db.prepare('SELECT id FROM suppliers WHERE name = ?').get(sname).id;
    }
    let totalCost = 0;
    let totalQty = 0;
    const lines = items.map((it) => {
      const vid = int(it.variant_id, 'товар', { min: 1 });
      const qty = int(it.qty, 'количество', { min: 1, max: 100000 });
      const cost = int(it.cost, 'закупочная цена');
      const v = db.prepare('SELECT v.id, v.product_id FROM variants v WHERE v.id = ?').get(vid);
      if (!v) fail(400, 'Товар не найден');
      totalCost += qty * cost;
      totalQty += qty;
      return { v, qty, cost };
    });
    const rid = Number(db.prepare('INSERT INTO receipts (supplier_id, doc_number, doc_date, user_id, total_cost, qty) VALUES (?,?,?,?,?,?)')
      .run(supplierId, docNumber, docDate, user.id, totalCost, totalQty).lastInsertRowid);
    for (const { v, qty, cost } of lines) {
      db.prepare('INSERT INTO receipt_items (receipt_id, variant_id, qty, cost) VALUES (?, ?, ?, ?)').run(rid, v.id, qty, cost);
      db.prepare('UPDATE variants SET stock = stock + ? WHERE id = ?').run(qty, v.id);
      if (cost > 0) db.prepare('UPDATE products SET cost = ? WHERE id = ?').run(cost, v.product_id);
      db.prepare('INSERT INTO stock_moves (variant_id, delta, reason, ref_id, user_id) VALUES (?, ?, ?, ?, ?)')
        .run(v.id, qty, 'receipt', rid, user.id);
    }
    return { id: rid, total_cost: totalCost, qty: totalQty };
  });
}

function listReceipts(user) {
  need(user, 'receive');
  return db.prepare(`SELECT r.id, r.doc_number, r.doc_date, r.total_cost, r.qty, s.name AS supplier, u.name AS by_user,
      date(r.created_at, '${TZ}') AS day
    FROM receipts r LEFT JOIN suppliers s ON s.id = r.supplier_id JOIN users u ON u.id = r.user_id
    ORDER BY r.id DESC LIMIT 30`).all();
}

// ---------- отчёты ----------
function report(user, period) {
  const days = { day: 1, week: 7, month: 30 }[period] || 1;
  const all = can(user, 'reportsAll');
  const own = all ? '' : `AND s.user_id = ${Number(user.id)}`;
  const range = `date(s.created_at, '${TZ}') > date('now', '${TZ}', '-${days} days')`;
  const prevRange = `date(s.created_at, '${TZ}') > date('now', '${TZ}', '-${days * 2} days')
    AND date(s.created_at, '${TZ}') <= date('now', '${TZ}', '-${days} days')`;
  const sum = (where) => db.prepare(`SELECT COALESCE(SUM(total), 0) AS revenue, COUNT(*) AS checks
    FROM sales s WHERE status = 'done' AND ${where} ${own}`).get();
  const cur = sum(range);
  const prev = sum(prevRange);
  const items = db.prepare(`SELECT COALESCE(SUM(i.qty), 0) AS qty, COALESCE(SUM(i.qty * i.cost), 0) AS cost
    FROM sale_items i JOIN sales s ON s.id = i.sale_id WHERE s.status = 'done' AND ${range} ${own}`).get();
  const refunds = db.prepare(`SELECT COUNT(*) AS n FROM sales s WHERE status = 'refunded' AND ${range} ${own}`).get().n;
  const out = {
    period, days,
    revenue: cur.revenue, checks: cur.checks, avg: cur.checks ? Math.round(cur.revenue / cur.checks) : 0,
    prev_revenue: prev.revenue, items_sold: items.qty, refunds,
    profit: all ? cur.revenue - items.cost : undefined,
    payments: db.prepare(`SELECT payment, COALESCE(SUM(total), 0) AS sum, COUNT(*) AS n FROM sales s
      WHERE status = 'done' AND ${range} ${own} GROUP BY payment`).all()
  };
  out.series = db.prepare(`WITH RECURSIVE d(n, day) AS (
      SELECT 13, date('now', '${TZ}', '-13 days') UNION ALL SELECT n - 1, date(day, '+1 day') FROM d WHERE n > 0)
    SELECT d.day, COALESCE((SELECT SUM(total) FROM sales s WHERE status = 'done' AND date(s.created_at, '${TZ}') = d.day ${own}), 0) AS revenue
    FROM d ORDER BY d.day`).all();
  out.top = db.prepare(`SELECT i.name, SUM(i.qty) AS qty, SUM(i.qty * i.price) AS revenue
    FROM sale_items i JOIN sales s ON s.id = i.sale_id WHERE s.status = 'done' AND ${range} ${own}
    GROUP BY i.product_id ORDER BY revenue DESC LIMIT 5`).all();
  if (all) {
    out.sellers = db.prepare(`SELECT u.name, COALESCE(SUM(s.total), 0) AS revenue, COUNT(s.id) AS checks
      FROM sales s JOIN users u ON u.id = s.user_id WHERE s.status = 'done' AND ${range}
      GROUP BY u.id ORDER BY revenue DESC`).all();
  }
  out.low = db.prepare(`SELECT p.name, v.size, v.stock FROM variants v JOIN products p ON p.id = v.product_id
    WHERE p.active = 1 AND v.stock <= p.low_stock ORDER BY v.stock, p.name LIMIT 20`).all();
  const st = db.prepare('SELECT COALESCE(SUM(v.stock), 0) AS units, COUNT(DISTINCT p.id) AS models FROM variants v JOIN products p ON p.id = v.product_id WHERE p.active = 1').get();
  out.stock_units = st.units;
  if (all) {
    const w = db.prepare(`SELECT AVG(first_reply_at - first_in_at) AS avg, COUNT(first_reply_at) AS answered, COUNT(*) AS total
      FROM deals WHERE first_in_at >= CAST(strftime('%s', 'now', '-7 days') AS INTEGER)`).get();
    out.wa_first_reply = { avg_min: w.answered ? Math.round(w.avg / 60) : null, answered: w.answered, total: w.total };
  }
  out.models = st.models;
  return out;
}

// ---------- сотрудники ----------
function listUsers(user) {
  need(user, 'staff');
  return db.prepare(`SELECT u.id, u.name, u.role, u.login, u.active, u.pin_hash IS NOT NULL AS has_pin,
      u.pass_hash IS NOT NULL AS has_password,
      (SELECT strftime('%d.%m %H:%M', MAX(created_at), '${TZ}') FROM sales WHERE user_id = u.id) AS last_sale
    FROM users u ORDER BY u.active DESC, u.role, u.name`).all();
}

function pinTaken(pin, exceptId) {
  for (const u of db.prepare("SELECT id, pin_hash FROM users WHERE pin_hash IS NOT NULL AND active = 1").all()) {
    if (u.id !== exceptId && checkSecret(pin, u.pin_hash)) return true;
  }
  return false;
}

function makeInvite(userId) {
  const token = newToken();
  db.prepare("UPDATE invites SET used = 1 WHERE user_id = ? AND used = 0").run(userId);
  db.prepare("INSERT INTO invites (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+2 days'))").run(sha256(token), userId);
  return `${PUBLIC_URL}/#/invite/${token}`;
}

function saveUser(user, body, id) {
  need(user, 'staff');
  const name = str(body.name, 'Имя', { max: 60 });
  const role = Object.keys(ROLE_NAMES).includes(body.role) ? body.role : fail(400, 'Выберите роль');
  return tx(() => {
    let uid = id;
    if (uid) {
      const old = db.prepare('SELECT id, role FROM users WHERE id = ?').get(uid);
      if (!old) fail(404, 'Сотрудник не найден');
      if (uid === user.id && (role !== 'owner' || body.active === false)) fail(400, 'Нельзя снять права владельца с самого себя');
      db.prepare('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?').run(name, role, body.active === false ? 0 : 1, uid);
      if (body.active === false) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid);
    } else {
      uid = Number(db.prepare('INSERT INTO users (name, role) VALUES (?, ?)').run(name, role).lastInsertRowid);
    }
    const out = { id: uid };
    if (body.pin) fail(400, 'Вход по PIN выключен: сотрудник входит по логину и паролю.');
    if (body.login) {
      const login = str(body.login, 'Логин', { max: 60 }).toLowerCase();
      if (!/^[a-z0-9._@+-]{3,60}$/.test(login)) fail(400, 'Логин: латиница, цифры, точка; от 3 символов');
      const other = db.prepare('SELECT id FROM users WHERE login = ? AND id != ?').get(login, uid);
      if (other) fail(409, 'Такой логин уже занят');
      db.prepare('UPDATE users SET login = ? WHERE id = ?').run(login, uid);
    }
    if (body.invite) out.invite = makeInvite(uid);
    return out;
  });
}

// ---------- чаты WhatsApp ----------
const wrap = (fn) => { try { return fn(); } catch (e) { if (e instanceof HttpError) throw e; fail(e.status || 500, e.message); } };
function listDeals(user, tab) {
  const all = can(user, 'chatsAll');
  const where = { free: 'd.is_open = 1 AND d.assigned_to IS NULL', mine: 'd.is_open = 1 AND d.assigned_to = ?', all: 'd.is_open = 1',
    closed: all ? 'd.is_open = 0' : 'd.is_open = 0 AND d.assigned_to = ?',
    // воронка: открытые + закрытые за 30 дней; продавец видит свои и ничьи
    funnel: "(d.is_open = 1 OR d.last_at > CAST(strftime('%s', 'now', '-30 days') AS INTEGER))" + (all ? '' : ' AND (d.assigned_to IS NULL OR d.assigned_to = ?)')
  }[tab] || 'd.is_open = 1 AND d.assigned_to IS NULL';
  if (tab === 'all' && !all) fail(403, 'Нет доступа');
  const args = where.includes('?') ? [user.id] : [];
  const rows = db.prepare(`SELECT d.id, d.stage, d.is_open, d.assigned_to, u.name AS taker, c.name AS client, c.do_not_contact, d.next_step, d.next_step_at, d.needs_manager,
      ${all ? 'c.review_note' : 'NULL AS review_note'}, d.last_at, d.first_in_at, d.first_reply_at,
      (SELECT CASE WHEN m.kind = 'text' THEN substr(m.text, 1, 90) ELSE m.kind END FROM wa_messages m WHERE m.client_id = d.client_id ORDER BY m.ts DESC, m.id DESC LIMIT 1) AS last_text,
      (SELECT CASE WHEN m.ai = 1 THEN 'ai' ELSE m.direction END FROM wa_messages m WHERE m.client_id = d.client_id ORDER BY m.ts DESC, m.id DESC LIMIT 1) AS last_dir
    FROM deals d JOIN clients c ON c.id = d.client_id LEFT JOIN users u ON u.id = d.assigned_to
    WHERE ${where} ORDER BY d.last_at DESC LIMIT 300`).all(...args);
  const counts = {
    free: db.prepare('SELECT COUNT(*) AS n FROM deals WHERE is_open = 1 AND assigned_to IS NULL').get().n,
    mine: db.prepare('SELECT COUNT(*) AS n FROM deals WHERE is_open = 1 AND assigned_to = ?').get(user.id).n
  };
  return { tab: tab || 'free', deals: rows, counts, stages: chats.STAGES, all };
}
function loadDeal(user, id) {
  const d = db.prepare('SELECT d.*, u.name AS taker FROM deals d LEFT JOIN users u ON u.id = d.assigned_to WHERE d.id = ?').get(id);
  if (!d) fail(404, 'Сделка не найдена');
  if (!chats.canSee(user, d, can(user, 'chatsAll'))) fail(403, 'Эту сделку ведёт другой сотрудник');
  return d;
}
function dealView(user, id) {
  const all = can(user, 'chatsAll');
  const d = loadDeal(user, id);
  const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(d.client_id);
  const msgs = db.prepare(`SELECT m.id, m.direction, m.source, m.ai, m.kind, m.text, m.media_status, m.media_mime, m.media_seconds, m.status, m.error, m.ts, u.name AS author
    FROM wa_messages m LEFT JOIN users u ON u.id = m.author_id WHERE m.client_id = ? ORDER BY m.ts DESC, m.id DESC LIMIT 500`).all(c.id).reverse();
  const hasIn = msgs.some((x) => x.direction === 'in') || !!db.prepare("SELECT 1 FROM wa_messages WHERE client_id = ? AND direction = 'in'").get(c.id);
  const write = chats.canWrite(user, d, all);
  return {
    deal: { id: d.id, stage: d.stage, is_open: !!d.is_open, assigned_to: d.assigned_to, taker: d.taker, source: d.source, created_at: d.created_at,
      first_in_at: d.first_in_at, first_reply_at: d.first_reply_at, next_step: d.next_step || '', next_step_at: d.next_step_at || '', needs_manager: !!d.needs_manager,
      first_reply_min: d.first_in_at && d.first_reply_at ? Math.max(0, Math.round((d.first_reply_at - d.first_in_at) / 60)) : null },
    client: { id: c.id, name: c.name, phone: c.phone, lid_only: !c.phone, do_not_contact: !!c.do_not_contact, review_note: all ? c.review_note : null },
    messages: msgs.map((x) => ({ ...x, media_url: x.media_status === 'ok' ? '/api/media/' + x.id : null })),
    can: { take: !d.assigned_to && !!d.is_open, write, reply: write && hasIn && !c.do_not_contact, stage: write, all },
    stages: chats.STAGES, me: user.id
  };
}
function updateDeal(user, id, body) {
  const all = can(user, 'chatsAll');
  const d = loadDeal(user, id);
  if (!chats.canWrite(user, d, all)) fail(403, d.assigned_to ? 'Эту сделку ведёт другой сотрудник' : 'Сначала нажмите «Взял»');
  return tx(() => {
    if (body.stage !== undefined) {
      if (!chats.STAGES[body.stage]) fail(400, 'Неверный этап');
      const open = ['won', 'lost'].includes(body.stage) ? 0 : 1;
      if (open && !d.is_open && db.prepare('SELECT 1 FROM deals WHERE client_id = ? AND is_open = 1 AND id != ?').get(d.client_id, d.id)) {
        fail(409, 'У клиента уже есть открытая сделка');
      }
      db.prepare('UPDATE deals SET stage = ?, is_open = ? WHERE id = ?').run(body.stage, open, d.id);
    }
    if (body.do_not_contact !== undefined) db.prepare('UPDATE clients SET do_not_contact = ? WHERE id = ?').run(body.do_not_contact ? 1 : 0, d.client_id);
    if (body.next_step !== undefined || body.next_step_at !== undefined) {
      const text = str(body.next_step ?? d.next_step ?? '', 'Следующий шаг', { required: false, max: 200 });
      const at = String(body.next_step_at ?? d.next_step_at ?? '').trim();
      if (at && (!/^\d{4}-\d{2}-\d{2}$/.test(at) || isNaN(Date.parse(at)))) fail(400, 'Неверная дата следующего шага');
      db.prepare('UPDATE deals SET next_step = ?, next_step_at = ? WHERE id = ?').run(text || null, at || null, d.id);
    }
    if (body.review_done && all) db.prepare('UPDATE clients SET review_note = NULL WHERE id = ?').run(d.client_id);
    return { ok: true };
  });
}
function serveMedia(req, res, user, msgId) {
  const msg = db.prepare("SELECT id, client_id, media_path, media_mime, kind FROM wa_messages WHERE id = ? AND media_status = 'ok'").get(msgId);
  if (!msg) fail(404, 'Файл не найден');
  const all = can(user, 'chatsAll');
  const deals = db.prepare('SELECT assigned_to FROM deals WHERE client_id = ?').all(msg.client_id);
  if (!all && !deals.some((d) => d.assigned_to == null || d.assigned_to === user.id)) fail(403, 'Нет доступа');
  const file = chats.mediaFile(msg);
  let st;
  try { st = fs.statSync(file); } catch { fail(404, 'Файл не найден'); }
  const headers = { ...SEC_HEADERS, 'Content-Type': msg.media_mime || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600',
    'Content-Disposition': msg.kind === 'document' ? 'attachment' : 'inline' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    // iPhone (Safari) играет голосовые только с поддержкой частей файла
    let start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
    let end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  return fs.createReadStream(file).pipe(res);
}

// ---------- «Чаты»: окно мессенджера поверх тех же данных ----------
// чат = клиент; его сделка — открытая, а если открытой нет — последняя
const CUR_DEAL = '(SELECT d.id FROM deals d WHERE d.client_id = c.id ORDER BY d.is_open DESC, d.id DESC LIMIT 1)';
function chatVisible(user, row, all) { return all || (row.deal_id != null && (row.assigned_to == null || row.assigned_to === user.id)); }
function listChats(user, tab, q) {
  const all = can(user, 'chatsAll');
  const rows = db.prepare(`SELECT c.id AS client_id, c.name, c.do_not_contact, ${all ? 'c.review_note' : 'NULL AS review_note'},
      d.id AS deal_id, d.stage, d.is_open, d.assigned_to, u.name AS taker, d.needs_manager,
      lm.id AS last_id, lm.kind AS last_kind, substr(lm.text, 1, 90) AS last_text, CASE WHEN lm.ai = 1 THEN 'ai' ELSE lm.direction END AS last_dir, lm.ts AS last_ts,
      (SELECT COUNT(*) FROM wa_messages m WHERE m.client_id = c.id AND m.direction = 'in' AND m.id > COALESCE(r.last_read_id, 0)) AS unread
    FROM clients c
    LEFT JOIN deals d ON d.id = ${CUR_DEAL}
    LEFT JOIN users u ON u.id = d.assigned_to
    LEFT JOIN chat_reads r ON r.client_id = c.id AND r.user_id = ?
    JOIN wa_messages lm ON lm.id = (SELECT m2.id FROM wa_messages m2 WHERE m2.client_id = c.id ORDER BY m2.ts DESC, m2.id DESC LIMIT 1)`).all(user.id);
  const needle = String(q || '').trim().toLowerCase().slice(0, 60);
  let list = rows.filter((r) => chatVisible(user, r, all));
  const counts = {
    mine: list.filter((r) => r.assigned_to === user.id).length,
    free: list.filter((r) => r.deal_id != null && r.assigned_to == null && r.is_open).length,
    all: list.length,
    unread: list.reduce((a, r) => a + (r.unread > 0 ? 1 : 0), 0)
  };
  if (tab === 'mine') list = list.filter((r) => r.assigned_to === user.id);
  else if (tab === 'free') list = list.filter((r) => r.deal_id != null && r.assigned_to == null && r.is_open);
  if (needle) list = list.filter((r) => String(r.name || '').toLowerCase().includes(needle));
  list.sort((a, b) => (b.unread > 0) - (a.unread > 0) || b.last_ts - a.last_ts || b.last_id - a.last_id);
  return { chats: list.slice(0, 300), counts, stages: chats.STAGES, all };
}
function chatRow(user, clientId) {
  const r = db.prepare(`SELECT c.id AS client_id, d.id AS deal_id, d.assigned_to FROM clients c LEFT JOIN deals d ON d.id = ${CUR_DEAL} WHERE c.id = ?`).get(clientId);
  if (!r) fail(404, 'Чат не найден');
  if (!chatVisible(user, r, can(user, 'chatsAll'))) fail(403, 'Этот чат ведёт другой сотрудник');
  return r;
}
function chatView(user, clientId) {
  const r = chatRow(user, clientId);
  if (r.deal_id) return { ...dealView(user, r.deal_id), client_id: r.client_id };
  // клиент без сделки (например, старая история) — только руководителю, только чтение
  const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
  const msgs = db.prepare(`SELECT m.id, m.direction, m.source, m.ai, m.kind, m.text, m.media_status, m.media_mime, m.media_seconds, m.status, m.error, m.ts, u.name AS author
    FROM wa_messages m LEFT JOIN users u ON u.id = m.author_id WHERE m.client_id = ? ORDER BY m.ts DESC, m.id DESC LIMIT 500`).all(c.id).reverse();
  return { client_id: c.id, deal: null, client: { id: c.id, name: c.name, phone: c.phone, lid_only: !c.phone, do_not_contact: !!c.do_not_contact, review_note: c.review_note },
    messages: msgs.map((x) => ({ ...x, media_url: x.media_status === 'ok' ? '/api/media/' + x.id : null })),
    can: { take: false, write: false, reply: false, stage: false, all: true }, stages: chats.STAGES, me: user.id };
}
function markRead(user, clientId, lastId) {
  chatRow(user, clientId);
  const max = db.prepare('SELECT MAX(id) AS m FROM wa_messages WHERE client_id = ?').get(clientId).m || 0;
  const id = Math.min(Number(lastId) || 0, max);
  db.prepare(`INSERT INTO chat_reads (user_id, client_id, last_read_id) VALUES (?, ?, ?)
    ON CONFLICT(user_id, client_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`).run(user.id, clientId, id);
  return { ok: true };
}
function listTemplates() { return db.prepare('SELECT id, title, text, sort FROM reply_templates ORDER BY sort, id').all(); }
function saveTemplate(body, id) {
  const title = str(body.title, 'Название', { max: 40 });
  const text = str(body.text, 'Текст', { max: 2000 });
  if (id) {
    if (!db.prepare('UPDATE reply_templates SET title = ?, text = ?, updated_at = datetime(\'now\') WHERE id = ?').run(title, text, id).changes) fail(404, 'Заготовка не найдена');
    return { id };
  }
  const sort = db.prepare('SELECT COALESCE(MAX(sort), 0) + 1 AS s FROM reply_templates').get().s;
  return { id: Number(db.prepare('INSERT INTO reply_templates (title, text, sort) VALUES (?, ?, ?)').run(title, text, sort).lastInsertRowid) };
}

// ---------- HTTP ----------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) { reject(new HttpError(413, 'Слишком большой запрос')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'Неверный формат')); }
    });
    req.on('error', reject);
  });
}

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { ...SEC_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(404); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      // все неизвестные пути — приложение
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, idx) => {
        if (e2) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(idx);
      });
    }
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

async function api(req, res, url) {
  const method = req.method;
  const p = url.pathname.replace(/^\/api/, '');
  const ip = req.headers['x-real-ip'] || req.socket.remoteAddress || '';
  // Защита от подделки запросов: все изменения — только из нашего приложения.
  if (method !== 'GET' && req.headers['x-crm'] !== '1') fail(403, 'Запрос отклонён');
  const body = method === 'GET' ? {} : await readBody(req);
  let m;

  if (p === '/health' && method === 'GET') return send(res, 200, { ok: true, version: VERSION });

  // служебное: снять блокировку входа (вызывает бот сервера на этом же сервере, не через интернет)
  if (p.startsWith('/internal/') && !internalOk(req)) fail(404, 'Не найдено');
  if (p === '/internal/revoke' && method === 'POST') {
    const uid = int(body.user_id, 'user_id', { min: 1 });
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid);
    const n = devs.revokeUser(uid);
    console.log(new Date().toISOString(), 'Через бот сервера закрыты все входы пользователя №' + uid + ', устройств забыто: ' + n);
    return send(res, 200, { ok: true });
  }
  if (p === '/internal/unlock' && method === 'POST') {
    const cleared = guard.unlock();
    console.log(new Date().toISOString(), 'Блокировка входа снята через бот сервера, записей:', cleared);
    return send(res, 200, { ok: true, cleared });
  }

  if (p === '/login' && method === 'POST') {
    if (body.pin !== undefined) fail(400, 'Вход по PIN выключен. Войдите по логину и паролю.');
    const loginName = typeof body.login === 'string' ? body.login.trim().toLowerCase().slice(0, 64) : '';
    const known = loginName ? db.prepare('SELECT id FROM users WHERE login = ?').get(loginName) : null;
    const bl = guard.blocked(ip, loginName, { trusted: !!known && devs.check(known.id, parseCookies(req).crm_dev, false) });
    if (bl) fail(429, guard.message(bl));
    let u = null;
    if (loginName && typeof body.password === 'string' && body.password) {
      const row = db.prepare('SELECT id, pass_hash FROM users WHERE login = ? AND active = 1').get(loginName);
      if (row && checkSecret(body.password, row.pass_hash)) u = row;
    }
    if (!u) { guard.failed(ip, loginName); fail(401, 'Неверный логин или пароль'); }
    guard.succeeded(ip, loginName);
    return beginSecondStep(req, res, u.id, ip);
  }

  if (p === '/2fa/state' && method === 'GET') {
    const pend = tfa.pending.get(parseCookies(req).crm_2fa);
    const u = pend && db.prepare('SELECT id, login, name FROM users WHERE id = ? AND active = 1').get(pend.user_id);
    if (!u) fail(401, 'Время на ввод кода вышло. Войдите заново.');
    if (pend.kind === 'verify') return send(res, 200, { step: '2fa' });
    const e = tfa.startEnroll(u.id, u.login || u.name);
    res.setHeader('Cache-Control', 'no-store');
    return send(res, 200, { step: 'enroll', svg: e.svg, secret: e.secret, account: u.login || u.name });
  }
  if (p === '/2fa' && method === 'POST') {
    const pt = parseCookies(req).crm_2fa;
    const pend = tfa.pending.get(pt);
    const u = pend && pend.kind !== 'device' && db.prepare('SELECT id, login, name, role FROM users WHERE id = ? AND active = 1').get(pend.user_id);
    if (!u) fail(401, 'Время на ввод кода вышло. Войдите заново.');
    const bl = guard.blocked(ip, u.login, { trusted: devs.check(u.id, parseCookies(req).crm_dev, false) });
    if (bl) fail(429, guard.message(bl));
    const code = typeof body.code === 'string' ? body.code : '';
    const miss = () => {
      guard.failed(ip, u.login);
      if (tfa.pending.miss(pt)) { res.setHeader('Set-Cookie', pendingCookie('', 0)); fail(401, 'Слишком много неверных кодов. Войдите заново.'); }
      fail(400, 'Неверный код');
    };
    if (pend.kind === 'enroll') {
      const codes = tfa.confirmEnroll(u.id, code);
      if (!codes) miss();
      guard.succeeded(ip, u.login); tfa.pending.remove(pt);
      console.log(new Date().toISOString(), 'Вход: ' + u.login + ' включил Google Authenticator (' + ip + ')');
      const a = await afterSecond(req, res, u, ip);
      return send(res, 200, { ok: true, codes, ...a });
    }
    const ok = tfa.verify(u.id, code);
    if (!ok) miss();
    guard.succeeded(ip, u.login); tfa.pending.remove(pt);
    if (ok.how === 'backup') console.log(new Date().toISOString(), 'Вход: ' + u.login + ' ввёл резервный код, осталось ' + ok.left);
    const a = await afterSecond(req, res, u, ip);
    return send(res, 200, { ok: true, backupLeft: ok.how === 'backup' ? ok.left : undefined, ...a });
  }
  if (p === '/device/status' && method === 'GET') {
    const pt = parseCookies(req).crm_2fa;
    const pend = tfa.pending.get(pt);
    if (!pend || pend.kind !== 'device') return send(res, 200, { expired: true });
    let st;
    try { st = (await kitInternal('GET', '/internal/login-request/' + pend.data)).status; } catch { return send(res, 200, { wait: true }); }
    if (st === 'ok') {
      tfa.pending.remove(pt);
      const u = db.prepare('SELECT id, login FROM users WHERE id = ? AND active = 1').get(pend.user_id);
      if (!u) return send(res, 200, { expired: true });
      const t = devs.add(u.id, req.headers['user-agent'], ip);
      startSession(res, u.id); addCookies(res, devCookie(t, 365 * 86400), pendingCookie('', 0));
      console.log(new Date().toISOString(), 'Вход: ' + u.login + ' — новое устройство подтверждено в Telegram (' + ip + ')');
      return send(res, 200, { ok: true });
    }
    if (st === 'no' || st === 'expired') { tfa.pending.remove(pt); res.setHeader('Set-Cookie', pendingCookie('', 0)); return send(res, 200, { [st === 'no' ? 'denied' : 'expired']: true }); }
    return send(res, 200, { wait: true });
  }

  if ((m = p.match(/^\/invite\/([A-Za-z0-9_-]{20,})$/))) {
    const inv = db.prepare(`SELECT i.user_id, u.name, u.role, u.login FROM invites i JOIN users u ON u.id = i.user_id
      WHERE i.token_hash = ? AND i.used = 0 AND i.expires_at > datetime('now') AND u.active = 1`).get(sha256(m[1]));
    if (!inv) fail(404, 'Ссылка недействительна или устарела. Попросите новую у владельца.');
    if (method === 'GET') return send(res, 200, { name: inv.name, role: ROLE_NAMES[inv.role], login: inv.login });
    if (method === 'POST') {
      const pass = String(body.password || '');
      if (pass.length < 10) fail(400, 'Пароль — не короче 10 символов');
      let login = inv.login;
      if (!login) {
        login = str(body.login, 'Логин', { max: 60 }).toLowerCase();
        if (!/^[a-z0-9._@+-]{3,60}$/.test(login)) fail(400, 'Логин: латиница, цифры, точка; от 3 символов');
        if (db.prepare('SELECT id FROM users WHERE login = ?').get(login)) fail(409, 'Такой логин уже занят');
      }
      tx(() => {
        db.prepare('UPDATE users SET login = ?, pass_hash = ? WHERE id = ?').run(login, hashSecret(pass), inv.user_id);
        db.prepare('UPDATE invites SET used = 1 WHERE user_id = ?').run(inv.user_id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(inv.user_id);
      });
      tfa.disable(inv.user_id); // новый пароль по ссылке → Google Authenticator настраивается заново
      return beginSecondStep(req, res, inv.user_id, ip);
    }
  }

  const user = currentUser(req);
  if (!user) fail(401, 'Войдите в систему');

  if (p === '/logout' && method === 'POST') { endSession(req, res); return send(res, 200, { ok: true }); }
  if (p === '/me' && method === 'GET') {
    return send(res, 200, { ...user, role_name: ROLE_NAMES[user.role], can: permsOf(user), demo: isDemo(), version: VERSION });
  }
  if (p === '/me/2fa' && method === 'GET') return send(res, 200, tfa.status(user.id));
  if (p === '/me/2fa/backup' && method === 'POST') {
    const bl = guard.blocked(ip, String(user.id));
    if (bl) fail(429, guard.message(bl));
    const codes = tfa.newBackupCodes(user.id, typeof body.code === 'string' ? body.code : '');
    if (!codes) { guard.failed(ip, String(user.id)); fail(400, 'Неверный код из Google Authenticator'); }
    return send(res, 200, { codes });
  }
  if (p === '/categories' && method === 'GET') return send(res, 200, db.prepare('SELECT id, name FROM categories ORDER BY sort, name').all());
  if (p === '/suppliers' && method === 'GET') { need(user, 'receive'); return send(res, 200, db.prepare('SELECT id, name FROM suppliers ORDER BY name').all()); }

  if (p === '/products' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 60);
    const cat = Number(url.searchParams.get('cat') || 0) || 0;
    const all = url.searchParams.get('all') === '1' && can(user, 'editProducts');
    return send(res, 200, loadProducts(user, { q, cat, includeInactive: all }));
  }
  if (p === '/products' && method === 'POST') return send(res, 200, { id: saveProduct(user, body) });
  if ((m = p.match(/^\/products\/(\d+)$/)) && method === 'PUT') return send(res, 200, { id: saveProduct(user, body, Number(m[1])) });
  if ((m = p.match(/^\/variants\/(\d+)\/stock$/)) && method === 'POST') {
    adjustStock(user, Number(m[1]), int(body.stock, 'Остаток', { max: 100000 }), str(body.note, 'Причина', { required: false, max: 100 }));
    return send(res, 200, { ok: true });
  }

  if (p === '/sales' && method === 'POST') return send(res, 200, createSale(user, body));
  if (p === '/sales' && method === 'GET') {
    const day = url.searchParams.get('day') || db.prepare(`SELECT date('now', '${TZ}') AS d`).get().d;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail(400, 'Неверная дата');
    return send(res, 200, listSales(user, day));
  }
  if ((m = p.match(/^\/sales\/(\d+)\/refund$/)) && method === 'POST') { refundSale(user, Number(m[1])); return send(res, 200, { ok: true }); }

  if (p === '/receipts' && method === 'GET') return send(res, 200, listReceipts(user));
  if (p === '/receipts' && method === 'POST') return send(res, 200, createReceipt(user, body));

  if (p === '/reports' && method === 'GET') return send(res, 200, report(user, url.searchParams.get('period')));

  if (p === '/audit/views' && method === 'GET') {
    need(user, 'staff');
    const rows = db.prepare(`SELECT v.at, v.user_name, v.role, v.via, v.ip, c.name AS client FROM client_views v LEFT JOIN clients c ON c.id = v.client_id
      ORDER BY v.at DESC LIMIT 300`).all();
    return send(res, 200, { views: rows.map((r) => ({ at: new Date(r.at + 5 * 3600e3).toISOString().slice(0, 16).replace('T', ' '), user: r.user_name, role: ROLE_NAMES[r.role] || r.role, via: r.via, ip: r.ip, client: r.client || '—' })) });
  }
  if (p === '/users' && method === 'GET') return send(res, 200, listUsers(user));
  if (p === '/users' && method === 'POST') return send(res, 200, saveUser(user, body));
  if ((m = p.match(/^\/users\/(\d+)$/)) && method === 'PUT') return send(res, 200, saveUser(user, body, Number(m[1])));

  // ---------- WhatsApp через Evolution API (руководитель и владелец) ----------
  if (p.startsWith('/whatsapp')) {
    need(user, 'whatsapp');
    const waFail = (e) => fail(e.code && e.code >= 400 && e.code < 600 ? e.code : 500, e.message);
    if (p === '/whatsapp' && method === 'GET') {
      try { return send(res, 200, await wa.status()); }
      catch (e) { return send(res, 200, { state: 'error', error: e.message, engine: 'Evolution API', key: wa.keyState() }); }
    }
    if (p === '/whatsapp/connect' && method === 'POST') {
      try { return send(res, 200, await wa.connect({ number: body.number, refresh: !!body.refresh })); } catch (e) { waFail(e); }
    }
    if (p === '/whatsapp/logout' && method === 'POST') {
      try { await wa.logout(user.name); return send(res, 200, { ok: true }); } catch (e) { waFail(e); }
    }
    if (p === '/whatsapp/key' && method === 'PUT') {
      try { const k = await wa.setKey(body.key, user.name); hookUp().then((r) => console.log('WhatsApp:', r)); return send(res, 200, { key: k }); } catch (e) { waFail(e); }
    }
    fail(404, 'Не найдено');
  }

  // ---------- «Мозг ИИ» (только руководитель и владелец) ----------
  if (p === '/ai' || p.startsWith('/ai/')) {
    need(user, 'aiBrain');
    const who = user.name;
    const run = async (fn) => {
      try { return send(res, 200, await fn()); }
      catch (e) { if (e.pii) return send(res, 409, { error: e.message, pii: e.pii }); if (e instanceof HttpError) throw e; fail(e.status || 500, e.message); }
    };
    if (p === '/ai' && method === 'GET') return send(res, 200, { ...ai.state(), history: ai.history() });
    if (p === '/ai/instruction' && method === 'PUT') return run(() => ai.saveInstruction(who, body.text));
    if (p === '/ai/topics' && method === 'POST') return run(() => ai.saveTopic(who, 0, body));
    if ((m = p.match(/^\/ai\/topics\/(\d+)$/)) && method === 'PUT') return run(() => ai.saveTopic(who, Number(m[1]), body));
    if ((m = p.match(/^\/ai\/topics\/(\d+)$/)) && method === 'DELETE') return run(() => ai.deleteTopic(who, Number(m[1])));
    if (p === '/ai/faq' && method === 'POST') return run(() => ai.saveFaq(who, 0, body));
    if (p === '/ai/faq/import' && method === 'POST') return run(() => ai.importFaq(who, body.text, !!body.dry_run, !!body.confirm_pii));
    if ((m = p.match(/^\/ai\/faq\/(\d+)$/)) && method === 'PUT') return run(() => ai.saveFaq(who, Number(m[1]), body));
    if ((m = p.match(/^\/ai\/faq\/(\d+)$/)) && method === 'DELETE') return run(() => ai.deleteFaq(who, Number(m[1])));
    if (p === '/ai/tests' && method === 'POST') return run(() => ai.saveTest(who, 0, body));
    if (p === '/ai/tests/run' && method === 'POST') return run(() => ai.runTests());
    if ((m = p.match(/^\/ai\/tests\/(\d+)$/)) && method === 'PUT') return run(() => ai.saveTest(who, Number(m[1]), body));
    if ((m = p.match(/^\/ai\/tests\/(\d+)$/)) && method === 'DELETE') return run(() => ai.deleteTest(who, Number(m[1])));
    if (p === '/ai/try' && method === 'POST') return run(() => ai.answer(body.question));
    if (p === '/ai/mode' && method === 'PUT') return run(() => ai.saveMode(who, body));
    if (p === '/ai/key' && method === 'PUT') return run(() => ai.setKey(who, body.key));
    if ((m = p.match(/^\/ai\/history\/(\d+)$/)) && method === 'GET') return run(() => ai.historyItem(Number(m[1])));
    if ((m = p.match(/^\/ai\/history\/(\d+)\/restore$/)) && method === 'POST') return run(() => ai.restore(who, Number(m[1])));
    fail(404, 'Не найдено');
  }

  // ---------- «Чаты» ----------
  if (p === '/chats' && method === 'GET') { need(user, 'chats'); return send(res, 200, listChats(user, url.searchParams.get('tab'), url.searchParams.get('q'))); }
  if ((m = p.match(/^\/chats\/(\d+)$/)) && method === 'GET') { need(user, 'chats'); const v = chatView(user, Number(m[1])); logView(user, v.client && v.client.id, 'чат', ip); return send(res, 200, v); }
  if ((m = p.match(/^\/chats\/(\d+)\/read$/)) && method === 'POST') { need(user, 'chats'); return send(res, 200, markRead(user, Number(m[1]), body.last_id)); }
  if (p === '/templates' && method === 'GET') { need(user, 'chats'); return send(res, 200, { templates: listTemplates(), canEdit: can(user, 'chatsAll') }); }
  if (p === '/templates' && method === 'POST') { need(user, 'chatsAll'); return send(res, 200, saveTemplate(body)); }
  if ((m = p.match(/^\/templates\/(\d+)$/)) && method === 'PUT') { need(user, 'chatsAll'); return send(res, 200, saveTemplate(body, Number(m[1]))); }
  if ((m = p.match(/^\/templates\/(\d+)$/)) && method === 'DELETE') {
    need(user, 'chatsAll');
    db.prepare('DELETE FROM reply_templates WHERE id = ?').run(Number(m[1]));
    return send(res, 200, { ok: true });
  }

  // ---------- чаты WhatsApp: сделки и переписка ----------
  if (p === '/deals' && method === 'GET') { need(user, 'chats'); return send(res, 200, listDeals(user, url.searchParams.get('tab'))); }
  if ((m = p.match(/^\/deals\/(\d+)$/)) && method === 'GET') { need(user, 'chats'); const v = dealView(user, Number(m[1])); logView(user, v.client && v.client.id, 'сделка', ip); return send(res, 200, v); }
  if ((m = p.match(/^\/deals\/(\d+)\/take$/)) && method === 'POST') {
    need(user, 'chats');
    const r = wrap(() => chats.take(user, Number(m[1])));
    db.prepare('UPDATE deals SET needs_manager = 0 WHERE id = ? AND assigned_to = ?').run(Number(m[1]), user.id);
    tg.markTaken(Number(m[1])).catch(() => {});
    return send(res, 200, r);
  }
  if ((m = p.match(/^\/deals\/(\d+)\/reply$/)) && method === 'POST') {
    need(user, 'chats');
    try { return send(res, 200, await chats.reply(user, Number(m[1]), body.text, can(user, 'chatsAll'))); }
    catch (e) { fail(e.status || 500, e.message); }
  }
  if ((m = p.match(/^\/deals\/(\d+)$/)) && method === 'PUT') { need(user, 'chats'); return send(res, 200, updateDeal(user, Number(m[1]), body)); }
  if ((m = p.match(/^\/media\/(\d+)$/)) && method === 'GET') { need(user, 'chats'); return serveMedia(req, res, user, Number(m[1])); }

  // ---------- Telegram-бот уведомлений ----------
  if (p === '/tg' && method === 'GET') {
    need(user, 'chats');
    return send(res, 200, { ...tg.info(), canConfigure: can(user, 'tgConfig'), links: tg.myLinks(user.id).map((l) => ({ tg_name: l.tg_name, created_at: l.created_at })) });
  }
  if (p === '/tg/token' && method === 'PUT') { need(user, 'tgConfig'); try { return send(res, 200, await tg.configure(body.token, user.name)); } catch (e) { fail(e.status || 500, e.message); } }
  if (p === '/tg/connect' && method === 'POST') {
    need(user, 'chats');
    const link = tg.connectLink(user.id);
    if (!link) fail(400, 'Бот уведомлений ещё не подключён. Его подключает владелец в разделе «WhatsApp».');
    return send(res, 200, { url: link });
  }
  if (p === '/tg/me' && method === 'DELETE') { need(user, 'chats'); tg.unlinkUser(user.id); return send(res, 200, { ok: true }); }

  if (p === '/system' && method === 'GET') {
    need(user, 'system');
    const size = fs.statSync(DB_PATH).size;
    const dir = process.env.CRM_BACKUP_DIR || '/var/backups/crm';
    let backups = [];
    try { backups = fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort().reverse(); } catch { /* нет папки */ }
    return send(res, 200, { version: VERSION, db_size: size, backups: backups.slice(0, 14), node: process.version, uptime: Math.round(process.uptime()) });
  }

  fail(404, 'Не найдено');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/wa-hook/')) return await chats.handleHook(req, res, url.pathname);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(new Date().toISOString(), req.method, url.pathname, e);
    return send(res, 500, { error: 'Ошибка на сервере. Попробуйте ещё раз.' });
  }
});

// старые сессии и приглашения — чистим раз в час
// вход по PIN выключен — старые PIN не действуют
db.prepare('UPDATE users SET pin_hash = NULL WHERE pin_hash IS NOT NULL').run();
// включение двухфакторного входа: старые сессии (вошедшие без кода) закрываем один раз
if (!db.prepare("SELECT 1 FROM meta WHERE key = '2fa_sessions_reset'").get()) {
  db.prepare('DELETE FROM sessions').run();
  db.prepare("INSERT INTO meta (key, value) VALUES ('2fa_sessions_reset', ?)").run(new Date().toISOString());
  console.log('2FA: старые сессии закрыты');
}
setInterval(() => {
  guard.cleanup(); tfa.pending.cleanup(); devs.cleanup();
  db.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')").run();
  db.prepare("DELETE FROM invites WHERE expires_at < datetime('now', '-7 days')").run();
}, 3600e3).unref();

responder.setNotifier((id) => tg.notifyHandoff(id).catch((e) => console.error('tg:', e.message)));
chats.setNotifier({ deal: (id) => tg.notifyDeal(id).catch((e) => console.error('tg:', e.message)), summary: (n) => tg.notifySummary(n).catch(() => {}) });
async function hookUp() {
  const secret = process.env.CRM_WA_HOOK_SECRET || '';
  if (!wa.keyState().keyOk) return 'ключ Evolution не задан';
  if (secret.length < 32) return 'нет CRM_WA_HOOK_SECRET';
  try { return (await wa.ensureWebhook(`${PUBLIC_URL}/api/wa-hook/${secret}`, secret)) ? 'вебхук настроен' : 'вебхук уже настроен'; }
  catch (e) { return 'вебхук не настроен: ' + e.message; }
}
server.listen(PORT, HOST, async () => {
  console.log(`CRM «Кит» ${VERSION} слушает ${HOST}:${PORT}; WhatsApp: ключ ${wa.keyState().keyOk ? 'задан' : 'не задан'}`);
  if (process.env.CRM_NO_BACKGROUND === '1') return;
  console.log('WhatsApp:', await hookUp());
  chats.start();
  tg.start().then((i) => console.log('Telegram-бот уведомлений:', i.status, i.username ? '@' + i.username : '', i.lastError || ''));
});
