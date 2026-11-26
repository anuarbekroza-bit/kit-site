'use strict';
// CRM «Кит» — сервер. Только встроенные модули Node.js.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db, tx, migrate, seedDemo, isDemo, DB_PATH } = require('./db');
const wa = require('./whatsapp');

const PORT = Number(process.env.PORT || 3100);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://crm.r-agent.kz';
const TZ = process.env.CRM_TZ_OFFSET || '+5 hours'; // Казахстан, UTC+5
const VERSION = '0.1.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_DAYS = 14;

migrate();
if (process.env.CRM_SEED_DEMO !== '0') seedDemo();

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
  whatsapp: ['manager', 'owner']
};
const can = (user, action) => !!user && CAN[action].includes(user.role);
const need = (user, action) => { if (!can(user, action)) fail(403, 'Нет доступа'); };
function permsOf(user) {
  const out = {};
  for (const k of Object.keys(CAN)) out[k] = can(user, k);
  return out;
}

// ---------- защита от подбора ----------
const attempts = new Map(); // ip -> {n, until}
function checkRate(ip) {
  const a = attempts.get(ip);
  if (a && a.until > Date.now() && a.n >= 10) fail(429, 'Слишком много попыток. Подождите 15 минут.');
}
function noteFail(ip) {
  const a = attempts.get(ip);
  if (!a || a.until < Date.now()) attempts.set(ip, { n: 1, until: Date.now() + 15 * 60e3 });
  else a.n += 1;
}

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
    if (body.pin) {
      const pin = String(body.pin);
      if (!/^\d{4,6}$/.test(pin)) fail(400, 'PIN — от 4 до 6 цифр');
      if (pinTaken(pin, uid)) fail(409, 'Такой PIN уже у другого сотрудника');
      db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(hashSecret(pin), uid);
    }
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

  if (p === '/login' && method === 'POST') {
    checkRate(ip);
    let u = null;
    if (body.pin) {
      const pin = String(body.pin);
      if (/^\d{4,6}$/.test(pin)) {
        u = db.prepare("SELECT id, pin_hash FROM users WHERE pin_hash IS NOT NULL AND active = 1").all()
          .find((x) => checkSecret(pin, x.pin_hash)) || null;
      }
    } else if (body.login && body.password) {
      const row = db.prepare('SELECT id, pass_hash FROM users WHERE login = ? AND active = 1').get(String(body.login).trim().toLowerCase());
      if (row && checkSecret(String(body.password), row.pass_hash)) u = row;
    }
    if (!u) { noteFail(ip); fail(401, body.pin ? 'Неверный PIN' : 'Неверный логин или пароль'); }
    attempts.delete(ip);
    startSession(res, u.id);
    return send(res, 200, { ok: true });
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
      startSession(res, inv.user_id);
      return send(res, 200, { ok: true });
    }
  }

  const user = currentUser(req);
  if (!user) fail(401, 'Войдите в систему');

  if (p === '/logout' && method === 'POST') { endSession(req, res); return send(res, 200, { ok: true }); }
  if (p === '/me' && method === 'GET') {
    return send(res, 200, { ...user, role_name: ROLE_NAMES[user.role], can: permsOf(user), demo: isDemo(), version: VERSION });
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
      try { return send(res, 200, { key: await wa.setKey(body.key, user.name) }); } catch (e) { waFail(e); }
    }
    fail(404, 'Не найдено');
  }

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
setInterval(() => {
  db.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')").run();
  db.prepare("DELETE FROM invites WHERE expires_at < datetime('now', '-7 days')").run();
}, 3600e3).unref();

server.listen(PORT, HOST, () => console.log(`CRM «Кит» ${VERSION} слушает ${HOST}:${PORT}; WhatsApp: ключ ${wa.keyState().keyOk ? 'задан' : 'не задан'}`));
