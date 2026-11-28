'use strict';
// Сайт «Кит» + админка. Node.js без внешних пакетов, база SQLite.
// Сайт:   https://kit.r-agent.kz
// Админка: https://admin.r-agent.kz  (страницы /admin/...)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./db');
const { SECTIONS, ROLES, canEdit, byKey } = require('./schema');
const site = require('./site');
const ui = require('./admin-ui');
const images = require('./images');
const bot = require('./bot');
const voice = require('./voice');
const tts = require('./tts');
const srvBot = require('./server-bot');
const mon = require('./monitor');
const wa = require('./whatsapp');
const guard = require('./loginguard').create(store.db);
const tfa = require('./twofa').create(store.db, process.env.KIT_SECRET_KEY, 'Админка Кит');
const dev = require('./devices').create(store.db);

const PORT = Number(process.env.PORT || 3000);
const SITE_URL = process.env.SITE_URL || 'https://kit.r-agent.kz';
const ADMIN_URL = process.env.ADMIN_URL || 'https://admin.r-agent.kz';
const MAX_BODY = 15 * 1024 * 1024;

// ---------- кэш сайта ----------
let siteCache = null;
function siteHtml() {
  if (!siteCache) siteCache = site.render(store.getAll(), { baseUrl: SITE_URL });
  return siteCache;
}

// ---------- помощники ----------
// CSP админки: выполняются только наши скрипты — каждый получает разовую метку (nonce)
const ADMIN_CSP = "default-src 'self'; script-src 'self' 'nonce-{N}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; " +
  "connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'; report-uri /csp-report";
function send(res, code, body, type = 'text/html; charset=utf-8', headers = {}) {
  if (res.adminCsp && String(type).startsWith('text/html') && typeof body === 'string') {
    const nonce = crypto.randomBytes(16).toString('base64');
    body = body.replace(/<script>/g, `<script nonce="${nonce}">`);
    headers = { 'Content-Security-Policy': ADMIN_CSP.replace('{N}', nonce), ...headers };
  }
  res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(body);
}
const json = (res, code, obj, headers) => send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store', ...headers });
const redirect = (res, to, headers = {}) => { res.writeHead(303, { Location: to, ...headers }); res.end(); };

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Файл слишком большой'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
async function readJson(req, limit) {
  const t = await readBody(req, limit);
  try { return t ? JSON.parse(t) : {}; } catch { throw Object.assign(new Error('Неверные данные'), { code: 400 }); }
}
function cookies(req) {
  const o = {};
  for (const p of String(req.headers.cookie || '').split(';')) {
    const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  }
  return o;
}
const isHttps = req => req.headers['x-forwarded-proto'] === 'https';
const clientIp = req => String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');
function hostIsAdmin(req) {
  const h = String(req.headers.host || '').toLowerCase();
  return h.startsWith('admin.') || h.startsWith('localhost') || h.startsWith('127.0.0.1');
}

// ---------- защита входа: лимиты по адресу, логину и общий — в loginguard.js (хранятся в базе) ----------

// ---------- картинки ----------
const IMG_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
function serveImage(req, res, name) {
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) return send(res, 404, 'Not found', 'text/plain');
  const file = path.join(store.IMAGES_DIR, name);
  const type = IMG_TYPES[path.extname(name).toLowerCase()];
  if (!type) return send(res, 404, 'Not found', 'text/plain');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found', 'text/plain');
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'public, max-age=86400' });
    fs.createReadStream(file).pipe(res);
  });
}
const saveUpload = images.saveDataUrl;

// ---------- проверка данных раздела ----------
function validate(sec, data) {
  const errs = [];
  const check = (f, v, where) => {
    const s = v === undefined || v === null ? '' : String(v);
    if (f.required && f.type !== 'boolean' && !s.trim()) errs.push(`${where}«${f.label}» — обязательное поле`);
    if (f.pattern && s && !new RegExp(f.pattern).test(s)) errs.push(`${where}«${f.label}»: ${f.patternMsg || 'неверный формат'}`);
    if (f.type === 'image' && s && !/^\/images\/[a-zA-Z0-9._-]+$/.test(s)) errs.push(`${where}«${f.label}»: неверный путь к фото`);
  };
  if (sec.type === 'list') {
    if (!Array.isArray(data)) return ['Неверные данные'];
    if (data.length > 500) return ['Слишком много записей'];
    data.forEach((it, i) => sec.fields.forEach(f => check(f, it && it[f.name], `${sec.item} №${i + 1}: `)));
  } else {
    if (!data || typeof data !== 'object') return ['Неверные данные'];
    sec.fields.forEach(f => check(f, data[f.name], ''));
  }
  return errs;
}

// ---------- заявка с сайта ----------
const orderHits = new Map(); // ip -> [время заявок]
const ORDERS_PER_HOUR = 30;
function normPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  return /^7\d{10}$/.test(d) ? d : '';
}
async function siteOrder(req, res) {
  const ip = clientIp(req);
  const now = Date.now();
  const hits = (orderHits.get(ip) || []).filter(t => now - t < 3600 * 1000);
  if (hits.length >= 5) return json(res, 429, { error: 'Слишком много заявок. Напишите нам в WhatsApp.' });
  // общий лимит: не больше 30 заявок в час со всего сайта (считается по базе — перезапуск не сбрасывает)
  const lastHour = store.db.prepare("SELECT COUNT(*) AS n FROM orders WHERE at > datetime('now', '-1 hour')").get().n;
  if (lastHour >= ORDERS_PER_HOUR) {
    const last = Number(store.meta.get('order_flood_alert') || 0);
    if (Date.now() - last > 3600e3) {
      store.meta.set('order_flood_alert', String(Date.now()));
      store.log.add('сайт', 'общий лимит заявок: ' + ORDERS_PER_HOUR + ' за час — новые заявки временно не принимаются');
      srvBot.notifyOwners('⚠️ На сайт за последний час пришло ' + lastHour + ' заявок — сработал общий лимит (' + ORDERS_PER_HOUR + ' в час). Новые заявки временно не принимаются: похоже на спам. Проверьте заявки в админке.').catch(() => {});
    }
    return json(res, 429, { error: 'Сейчас слишком много заявок. Напишите нам в WhatsApp.' });
  }
  const b = await readJson(req, 10 * 1024);
  if (b.website) return json(res, 200, { ok: true }); // ловушка для спам-ботов
  const name = String(b.name || '').trim().slice(0, 60);
  const phone = normPhone(b.phone);
  if (!name) return json(res, 400, { error: 'Напишите, как к вам обращаться', field: 'name' });
  if (!phone) return json(res, 400, { error: 'Проверьте номер телефона: +7 и 10 цифр', field: 'phone' });
  hits.push(now); orderHits.set(ip, hits);
  const id = store.orders.create({ name, phone, product: String(b.product || '').trim().slice(0, 120), comment: String(b.comment || '').trim().slice(0, 500) });
  store.log.add('сайт', `новая заявка №${id} (${name})`);
  bot.notifyOrder(store.orders.byId(id)).catch(e => console.error('bot notify:', e.message));
  return json(res, 200, { ok: true, id });
}

// ---------- админка ----------
function sessionCookie(req, token, maxAge) {
  return `kit_sid=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
}
function publicUser(s) {
  const r = ROLES[s.role] || {};
  return { id: s.id, login: s.login, name: s.name, role: s.role, roleLabel: r.label, users: !!r.users, log: !!r.log, orders: !!r.orders,
    sections: SECTIONS.filter(x => canEdit(s.role, x.key)).map(x => x.key) };
}

const pendingCookie = (req, token, maxAge) => `kit_2fa=${token}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;

// ---------- второй шаг входа: Google Authenticator ----------
async function twoFactor(req, res, url) {
  const ip = clientIp(req);
  const pt = cookies(req).kit_2fa;
  const pend = tfa.pending.get(pt);
  const u = pend && store.users.byId(pend.user_id);
  const nocache = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
  if (!pend || !u) return redirect(res, '/admin/login?e=expired', { 'Set-Cookie': pendingCookie(req, '', 0) });
  if (req.method === 'GET') {
    if (pend.kind === 'enroll') {
      const e = tfa.startEnroll(u.id, u.login);
      return send(res, 200, ui.enrollPage({ svg: e.svg, secret: e.secret, login: u.login, err: url.searchParams.get('e') }), undefined, nocache);
    }
    return send(res, 200, ui.twofaPage({ err: url.searchParams.get('e') }), undefined, nocache);
  }
  const form = new URLSearchParams(await readBody(req, 4096));
  const code = String(form.get('code') || '');
  const bl = guard.blocked(ip, u.login, { trusted: dev.check(u.id, cookies(req).kit_dev, false) });
  if (bl) return redirect(res, '/admin/login?e=blocked&m=' + bl.minutes, { 'Set-Cookie': pendingCookie(req, '', 0) });
  if (pend.kind === 'enroll') {
    const codes = tfa.confirmEnroll(u.id, code);
    if (!codes) return codeMiss(req, res, pt, u, ip);
    guard.succeeded(ip, u.login); tfa.pending.remove(pt);
    store.log.add(u.login, 'включил Google Authenticator (' + ip + ')');
    const a = await afterSecond(req, u, ip);
    return send(res, 200, ui.backupCodesPage({ codes, first: true, next: a.next }), undefined, { ...nocache, 'Set-Cookie': a.cookies });
  }
  const ok = tfa.verify(u.id, code);
  if (!ok) return codeMiss(req, res, pt, u, ip);
  guard.succeeded(ip, u.login); tfa.pending.remove(pt);
  if (ok.how === 'backup') store.log.add(u.login, 'ввёл резервный код (осталось ' + ok.left + ')');
  const a = await afterSecond(req, u, ip);
  return redirect(res, a.next, { 'Set-Cookie': a.cookies });
}
const devCookie = (req, token, maxAge) => `kit_dev=${token}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
// пароль и код верны. Знакомое устройство → сразу вход и уведомление в Telegram; новое → ждём «Это я» владельца
async function afterSecond(req, u, ip) {
  const ua = req.headers['user-agent'] || '';
  const info = { app: 'admin', login: u.login, role: (ROLES[u.role] || {}).label, ua, ip, userId: u.id };
  if (dev.check(u.id, cookies(req).kit_dev)) {
    const token = store.sessions.create(u.id);
    store.log.add(u.login, 'вошёл в админку (знакомое устройство, ' + ip + ')');
    srvBot.loginAlert(info).catch(e => console.error('уведомление о входе:', e.message));
    return { next: '/admin/', cookies: [sessionCookie(req, token, 7 * 24 * 3600), pendingCookie(req, '', 0)] };
  }
  const rid = srvBot.approvals.make(info);
  const sent = await srvBot.loginAlert({ ...info, rid }).catch(() => 0);
  store.log.add(u.login, 'вход с нового устройства — ждёт подтверждения в Telegram (' + ip + ')');
  const pt = tfa.pending.create(u.id, 'device', ip, ua, 10, rid);
  return { next: '/admin/device' + (sent ? '' : '?nosend=1'), cookies: [pendingCookie(req, pt, 600)] };
}
// страница ожидания и опрос: подтвердил ли владелец вход
async function deviceWait(req, res, url) {
  const pt = cookies(req).kit_2fa;
  const pend = tfa.pending.get(pt);
  const ok = pend && pend.kind === 'device';
  if (url.pathname === '/admin/device') {
    if (!ok) return redirect(res, '/admin/login?e=expired');
    return send(res, 200, ui.deviceWaitPage({ nosend: url.searchParams.get('nosend') === '1' }), undefined, { 'Cache-Control': 'no-store' });
  }
  if (!ok) return json(res, 200, { expired: true });
  const st = srvBot.approvals.status(pend.data);
  if (st === 'ok') {
    const u = store.users.byId(pend.user_id);
    tfa.pending.remove(pt);
    if (!u) return json(res, 200, { expired: true });
    const t = dev.add(u.id, req.headers['user-agent'], clientIp(req));
    const token = store.sessions.create(u.id);
    store.log.add(u.login, 'вошёл в админку: новое устройство подтверждено в Telegram (' + clientIp(req) + ')');
    return json(res, 200, { ok: true }, { 'Set-Cookie': [sessionCookie(req, token, 7 * 24 * 3600), devCookie(req, t, 365 * 24 * 3600), pendingCookie(req, '', 0)] });
  }
  if (st === 'no' || st === 'expired') { tfa.pending.remove(pt); return json(res, 200, { [st === 'no' ? 'denied' : 'expired']: true }, { 'Set-Cookie': pendingCookie(req, '', 0) }); }
  return json(res, 200, { wait: true });
}
// служебные адреса для CRM (только с этого сервера, с общим токеном; снаружи закрыты и в nginx)
function internalOk(req) {
  const want = Buffer.from(String(process.env.INTERNAL_TOKEN || ''));
  const got = Buffer.from(String(req.headers['x-internal-token'] || ''));
  const local = !req.headers['x-real-ip'] && !req.headers['x-forwarded-for'] && /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress || '');
  return local && want.length >= 32 && got.length === want.length && crypto.timingSafeEqual(got, want);
}
async function internal(req, res, p) {
  if (!internalOk(req)) return send(res, 404, 'Not found', 'text/plain');
  if (p === '/internal/login-alert' && req.method === 'POST') {
    const b = await readJson(req, 8192);
    const info = { app: b.app === 'crm' ? 'crm' : 'admin', login: String(b.login || ''), role: String(b.role || ''), ua: String(b.ua || ''), ip: String(b.ip || ''), userId: Number(b.user_id) || 0 };
    if (b.need_approval) {
      const rid = srvBot.approvals.make(info);
      const sent = await srvBot.loginAlert({ ...info, rid }).catch(() => 0);
      return json(res, 200, { rid, sent });
    }
    srvBot.loginAlert(info).catch(e => console.error('уведомление о входе:', e.message));
    return json(res, 200, { ok: true });
  }
  const m = /^\/internal\/login-request\/([a-f0-9]{16,40})$/.exec(p);
  if (m && req.method === 'GET') return json(res, 200, { status: srvBot.approvals.status(m[1]) });
  return send(res, 404, 'Not found', 'text/plain');
}
function codeMiss(req, res, pt, u, ip) {
  guard.failed(ip, u.login);
  store.log.add(u.login, 'неверный код Google Authenticator (' + ip + ')');
  if (tfa.pending.miss(pt)) return redirect(res, '/admin/login?e=codes', { 'Set-Cookie': pendingCookie(req, '', 0) });
  return redirect(res, '/admin/2fa?e=bad');
}

async function admin(req, res, url) {
  const p = url.pathname;
  const sess = store.sessions.get(cookies(req).kit_sid);

  if (p === '/admin/login' && req.method === 'GET') {
    if (sess) return redirect(res, '/admin/');
    return send(res, 200, ui.loginPage(url.searchParams.get('e'), Number(url.searchParams.get('m')) || 0));
  }
  if (p === '/admin/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const form = new URLSearchParams(await readBody(req, 8192));
    const loginName = String(form.get('login') || '');
    const known = store.users.byLogin(loginName);
    const bl = guard.blocked(ip, loginName, { trusted: !!known && dev.check(known.id, cookies(req).kit_dev, false) });
    if (bl) { store.log.add(loginName.slice(0, 40) || '?', 'вход заблокирован лимитом (' + bl.scope + ', ' + ip + ')'); return redirect(res, '/admin/login?e=blocked&m=' + bl.minutes); }
    const u = store.users.byLogin(loginName);
    if (!u || !store.checkPassword(form.get('password') || '', u.pass_hash)) {
      guard.failed(ip, loginName);
      store.log.add(String(form.get('login') || '?').slice(0, 40), 'неудачная попытка входа (' + ip + ')');
      return redirect(res, '/admin/login?e=bad');
    }
    guard.succeeded(ip, loginName);
    // пароль верный → второй шаг: код из Google Authenticator (или его настройка, если ещё не включён)
    const kind = tfa.isEnabled(u.id) ? 'verify' : 'enroll';
    const pt = tfa.pending.create(u.id, kind, ip, req.headers['user-agent']);
    return redirect(res, '/admin/2fa', { 'Set-Cookie': pendingCookie(req, pt, 600) });
  }
  if (p === '/admin/2fa' && (req.method === 'GET' || req.method === 'POST')) return twoFactor(req, res, url);
  if ((p === '/admin/device' || p === '/admin/device/status') && req.method === 'GET') return deviceWait(req, res, url);
  if (p === '/admin/setup' && req.method === 'GET') {
    const t = url.searchParams.get('t') || '';
    const ok = store.setupLinks.valid(t);
    const owner = store.users.firstOwner();
    return send(res, 200, ui.setupPage({ token: ok ? t : '', err: url.searchParams.get('e'), hasOwner: !!owner, login: owner ? owner.login : '' }), undefined, { 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
  }
  if (p === '/admin/setup' && req.method === 'POST') {
    const ip = clientIp(req);
    if (guard.blocked(ip, '')) return redirect(res, '/admin/login?e=blocked');
    const form = new URLSearchParams(await readBody(req, 8192));
    const t = form.get('t') || '';
    if (!store.setupLinks.valid(t)) { guard.failed(ip, '(setup)'); return redirect(res, '/admin/setup?e=gone'); }
    const back = e => redirect(res, '/admin/setup?t=' + encodeURIComponent(t) + '&e=' + e);
    const login = String(form.get('login') || '').trim().toLowerCase();
    const pass = String(form.get('password') || '');
    if (!/^[a-z0-9._-]{3,32}$/.test(login)) return back('login');
    if (pass.length < 8) return back('pass');
    if (pass !== String(form.get('password2') || '')) return back('same');
    const owner = store.users.firstOwner();
    const other = store.users.byLogin(login);
    if (other && (!owner || other.id !== owner.id)) return back('taken');
    if (!store.setupLinks.use(t)) return redirect(res, '/admin/setup?e=gone');
    let id;
    if (owner) { store.users.update(owner.id, { login, password: pass }); id = owner.id; }
    else id = Number(store.users.create(login, login, 'owner', pass).lastInsertRowid);
    store.log.add(login, 'задал логин и пароль владельца по одноразовой ссылке (' + ip + ')');
    void id;
    return redirect(res, '/admin/login?e=setdone');
  }
  if (p === '/admin/logout' && req.method === 'POST') {
    if (sess) store.sessions.remove(sess.token);
    return redirect(res, '/admin/login', { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  if (!sess) {
    if (p.startsWith('/admin/api/')) return json(res, 401, { error: 'Войдите заново' });
    return redirect(res, '/admin/login');
  }

  if (p === '/admin/' || p === '/admin') {
    return send(res, 200, ui.appPage({ user: publicUser(sess), csrf: sess.csrf, sections: SECTIONS, roles: ROLES, siteUrl: SITE_URL }),
      undefined, { 'Cache-Control': 'no-store' });
  }

  if (!p.startsWith('/admin/api/')) return send(res, 404, 'Not found', 'text/plain');
  // все запросы API — только из самой админки
  if (req.method !== 'GET' && req.headers['x-csrf'] !== sess.csrf) return json(res, 403, { error: 'Обновите страницу и попробуйте снова' });
  const role = ROLES[sess.role] || {};
  let m;

  if ((m = /^\/admin\/api\/section\/([a-z]+)$/.exec(p))) {
    const sec = byKey[m[1]];
    if (!sec) return json(res, 404, { error: 'Нет такого раздела' });
    if (!canEdit(sess.role, sec.key)) return json(res, 403, { error: 'Нет доступа к этому разделу' });
    if (req.method === 'GET') return json(res, 200, { data: store.getSection(sec.key) });
    if (req.method === 'PUT') {
      const body = await readJson(req);
      const errs = validate(sec, body.data);
      if (errs.length) return json(res, 400, { error: errs.slice(0, 5).join('\n') });
      store.backup();
      store.setSection(sec.key, body.data);
      siteCache = null;
      store.log.add(sess.login, 'сохранил раздел «' + sec.label + '»');
      return json(res, 200, { ok: true, data: store.getSection(sec.key) });
    }
  }

  if (p === '/admin/api/upload' && req.method === 'POST') {
    const body = await readJson(req);
    const imgPath = saveUpload(body.data);
    store.log.add(sess.login, 'загрузил фото ' + imgPath);
    return json(res, 200, { path: imgPath });
  }

  if (p === '/admin/api/me/password' && req.method === 'PUT') {
    const body = await readJson(req);
    const u = store.users.byId(sess.id);
    if (!store.checkPassword(String(body.current || ''), u.pass_hash)) return json(res, 400, { error: 'Текущий пароль неверный' });
    if (String(body.next || '').length < 8) return json(res, 400, { error: 'Новый пароль — минимум 8 символов' });
    store.users.update(sess.id, { password: String(body.next) });
    const token = store.sessions.create(sess.id);
    store.log.add(sess.login, 'сменил свой пароль');
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, token, 7 * 24 * 3600) });
  }

  if (p.startsWith('/admin/api/orders') && !role.orders) return json(res, 403, { error: 'Заявки с сайта доступны владельцу и администратору' });
  if (p === '/admin/api/me/2fa' && req.method === 'GET') return json(res, 200, tfa.status(sess.id));
  if (p === '/admin/api/me/2fa/backup' && req.method === 'POST') {
    const b = await readJson(req, 4096);
    const bl = guard.blocked(clientIp(req), sess.login);
    if (bl) return json(res, 429, { error: guard.message(bl) });
    const codes = tfa.newBackupCodes(sess.id, b.code);
    if (!codes) { guard.failed(clientIp(req), sess.login); return json(res, 400, { error: 'Неверный код из Google Authenticator' }); }
    store.log.add(sess.login, 'получил новые резервные коды');
    return json(res, 200, { codes });
  }
  if (p === '/admin/api/orders' && req.method === 'GET') {
    // журнал: кто открывал заявки с сайта (имена и телефоны клиентов) — не чаще раза в 10 минут на сотрудника
    if (!store.db.prepare("SELECT 1 FROM log WHERE user = ? AND action = 'открыл заявки с сайта' AND at > datetime('now', '-10 minutes')").get(sess.login)) store.log.add(sess.login, 'открыл заявки с сайта');
    return json(res, 200, { data: store.orders.list(300), statuses: store.ORDER_STATUS });
  }
  if ((m = /^\/admin\/api\/orders\/(\d+)$/.exec(p)) && req.method === 'PUT') {
    const b = await readJson(req);
    if (!store.ORDER_STATUS[b.status]) return json(res, 400, { error: 'Неверный статус' });
    if (!store.orders.setStatus(m[1], b.status, sess.name || sess.login)) return json(res, 404, { error: 'Заявка не найдена' });
    store.log.add(sess.login, `заявка №${m[1]} → ${store.ORDER_STATUS[b.status]}`);
    return json(res, 200, { ok: true });
  }

  if (p === '/admin/api/bot' && req.method === 'GET') {
    const links = store.tg.links().filter(l => role.users || l.user_id === sess.id)
      .map(l => ({ chat_id: l.chat_id, tg_name: l.tg_name, login: l.login, name: l.name, created_at: l.created_at, daily: !!l.daily }));
    return json(res, 200, { ...bot.info(), canConfigure: !!role.users, links, voice: voice.info() });
  }
  if (p === '/admin/api/bot/voice' && req.method === 'PUT') {
    if (!role.users) return json(res, 403, { error: 'Голосовое управление включает только владелец' });
    const b = await readJson(req);
    const inf = await voice.configure(b.key);
    store.log.add(sess.login, b.key ? 'включил голосовое управление ботом (' + (inf.provider === 'gemini' ? 'Google Gemini' : 'OpenAI') + ')' : 'выключил голосовое управление ботом');
    return json(res, 200, inf);
  }
  if (p === '/admin/api/bot' && req.method === 'PUT') {
    if (!role.users) return json(res, 403, { error: 'Токен бота меняет только владелец' });
    const b = await readJson(req);
    const inf = await bot.configure(b.token);
    store.log.add(sess.login, b.token ? 'подключил Telegram-бота' + (inf.username ? ' @' + inf.username : '') : 'отключил Telegram-бота');
    return json(res, 200, inf);
  }
  if (p === '/admin/api/bot/connect' && req.method === 'POST') {
    const url = bot.connectLink(sess.id);
    if (!url) return json(res, 400, { error: 'Бот ещё не подключён. Владелец должен вставить токен бота.' });
    return json(res, 200, { url });
  }
  if ((m = /^\/admin\/api\/bot\/links\/(-?\d+)$/.exec(p)) && req.method === 'PUT') {
    const l = store.tg.links().find(x => x.chat_id === m[1]);
    if (!l) return json(res, 404, { error: 'Не найдено' });
    if (!role.users && l.user_id !== sess.id) return json(res, 403, { error: 'Нет доступа' });
    const b = await readJson(req);
    if (typeof b.daily === 'boolean') store.tg.setFlag(m[1], 'daily', b.daily);
    return json(res, 200, { ok: true });
  }

  // ---------- голос и ИИ: настройки, модели, прослушать, пробное голосовое, журнал, расход ----------
  if (p === '/admin/api/ai' && req.method === 'GET') {
    const models = await voice.listModels();
    const m0 = new Date(Date.now() + 5 * 3600 * 1000);
    const prev = new Date(Date.UTC(m0.getUTCFullYear(), m0.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    return json(res, 200, {
      info: voice.info(), settings: voice.settings(), models, voices: voice.VOICES, canConfigure: !!role.users,
      usage: voice.usage(), usagePrev: voice.usage(prev), ffmpeg: await tts.hasFfmpeg(),
      journal: voice.journal.list(60).map(j => ({ ...j, at: j.at })),
    });
  }
  if (p === '/admin/api/ai' && req.method === 'PUT') {
    if (!role.users) return json(res, 403, { error: 'Настройки голоса и ИИ меняет только владелец' });
    const b = await readJson(req);
    const out = voice.setSettings(b || {});
    store.log.add(sess.login, `изменил настройки голоса и ИИ (голос ${out.voice}, ответы: ${({ never: 'текстом', voice: 'голосом на голосовые', always: 'всегда голосом' })[out.reply_mode]})`);
    return json(res, 200, out);
  }
  if (p === '/admin/api/ai/preview' && req.method === 'POST') {
    const b = await readJson(req);
    const lang = b.lang === 'kk' ? 'kk' : 'ru';
    const text = String(b.text || '').trim().slice(0, 300) || (lang === 'kk' ? 'Сәлеметсіз бе! Мен «Кит» дүкенінің көмекшісімін. Карго шалбардың бағасы он екі мың тоғыз жүз теңге.' : 'Здравствуйте! Я помощник магазина «Кит». Брюки карго стоят двенадцать тысяч девятьсот тенге.');
    try {
      const a = await tts.synth(text, { lang, voice: voice.VOICES.includes(b.voice) ? b.voice : undefined, speed: b.speed ? Number(b.speed) : undefined, persona: typeof b.persona === 'string' ? b.persona.slice(0, 600) : undefined, wav: true });
      return send(res, 200, a.wav, 'audio/wav', { 'Cache-Control': 'no-store' });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/admin/api/ai/test' && req.method === 'POST') {
    const b = await readJson(req);
    try { const n = await bot.testVoice(sess.id, b.lang === 'kk' ? 'kk' : 'ru'); return json(res, 200, { sent: n }); }
    catch (e) { return json(res, e.code || 400, { error: e.message }); }
  }

  if ((m = /^\/admin\/api\/bot\/links\/(-?\d+)$/.exec(p)) && req.method === 'DELETE') {
    const l = store.tg.links().find(x => x.chat_id === m[1]);
    if (!l) return json(res, 404, { error: 'Не найдено' });
    if (!role.users && l.user_id !== sess.id) return json(res, 403, { error: 'Нет доступа' });
    store.tg.unlink(m[1]);
    store.log.add(sess.login, `отключил Telegram ${l.tg_name || ''} (${l.login})`);
    return json(res, 200, { ok: true });
  }

  // ---------- сервер: состояние, бэкапы, бот сервера (владелец и администраторы) ----------
  if (p.startsWith('/admin/api/server')) {
    if (!role.log) return json(res, 403, { error: 'Раздел «Сервер» доступен владельцу и администраторам' });
    if (p === '/admin/api/server' && req.method === 'GET') {
      const snap = await mon.snapshot();
      const links = store.srv.links().filter(l => role.users || l.user_id === sess.id)
        .map(l => ({ chat_id: l.chat_id, tg_name: l.tg_name, login: l.login, name: l.name, created_at: l.created_at, alerts: !!l.alerts, daily: !!l.daily }));
      return json(res, 200, { snap, problems: mon.problems(snap), report: mon.report(snap, false), bot: srvBot.info(), voice: voice.info(), canConfigure: !!role.users, links,
        backups: store.backupsList().slice(0, 30).map(b => ({ name: b.name, size: b.size, mtime: b.mtime })) });
    }
    if (p === '/admin/api/server/bot' && req.method === 'PUT') {
      if (!role.users) return json(res, 403, { error: 'Токен бота меняет только владелец' });
      const b = await readJson(req);
      const inf = await srvBot.configure(b.token);
      store.log.add(sess.login, b.token ? 'подключил бота сервера' + (inf.username ? ' @' + inf.username : '') : 'отключил бота сервера');
      return json(res, 200, inf);
    }
    if (p === '/admin/api/server/connect' && req.method === 'POST') {
      const url = srvBot.connectLink(sess.id);
      if (!url) return json(res, 400, { error: 'Бот сервера ещё не подключён. Владелец должен вставить его токен.' });
      return json(res, 200, { url });
    }
    if ((m = /^\/admin\/api\/server\/links\/(-?\d+)$/.exec(p)) && (req.method === 'DELETE' || req.method === 'PUT')) {
      const l = store.srv.links().find(x => x.chat_id === m[1]);
      if (!l) return json(res, 404, { error: 'Не найдено' });
      if (!role.users && l.user_id !== sess.id) return json(res, 403, { error: 'Нет доступа' });
      if (req.method === 'DELETE') {
        store.srv.unlink(m[1]);
        store.log.add(sess.login, `отключил Telegram ${l.tg_name || ''} (${l.login}) от бота сервера`);
      } else {
        const b = await readJson(req);
        for (const f of ['alerts', 'daily']) if (typeof b[f] === 'boolean') store.srv.setFlag(m[1], f, b[f]);
      }
      return json(res, 200, { ok: true });
    }
    if (p === '/admin/api/server/backup' && req.method === 'POST') {
      const file = store.backup();
      store.log.add(sess.login, 'сделал бэкап вручную');
      return json(res, 200, { ok: true, name: path.basename(file) });
    }
    if ((m = /^\/admin\/api\/server\/backups\/(kit-[\dT-]+\.db)$/.exec(p)) && req.method === 'GET') {
      if (!role.users) return json(res, 403, { error: 'Скачать бэкап может только владелец' });
      const b = store.backupsList().find(x => x.name === m[1]);
      if (!b) return json(res, 404, { error: 'Нет такой копии' });
      store.log.add(sess.login, 'скачал бэкап ' + b.name);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${b.name}"`, 'Content-Length': b.size, 'Cache-Control': 'no-store' });
      return fs.createReadStream(b.path).pipe(res);
    }
    return json(res, 404, { error: 'Не найдено' });
  }

  if (p === '/admin/api/log' && req.method === 'GET') {
    if (!role.log) return json(res, 403, { error: 'Нет доступа' });
    return json(res, 200, { data: store.log.list(300) });
  }

  if (p.startsWith('/admin/api/users')) {
    if (!role.users) return json(res, 403, { error: 'Только владелец управляет сотрудниками' });
    if (p === '/admin/api/users' && req.method === 'GET') return json(res, 200, { data: store.users.list() });
    if (p === '/admin/api/users' && req.method === 'POST') {
      const b = await readJson(req);
      const login = String(b.login || '').trim().toLowerCase();
      if (!/^[a-z0-9._-]{3,32}$/.test(login)) return json(res, 400, { error: 'Логин: 3–32 латинские буквы, цифры, точка, дефис' });
      if (!ROLES[b.role]) return json(res, 400, { error: 'Выберите уровень доступа' });
      if (String(b.password || '').length < 8) return json(res, 400, { error: 'Пароль — минимум 8 символов' });
      if (store.users.byLogin(login)) return json(res, 400, { error: 'Такой логин уже есть' });
      store.users.create(login, String(b.name || '').slice(0, 80), b.role, String(b.password));
      store.log.add(sess.login, `добавил сотрудника ${login} (${ROLES[b.role].label})`);
      return json(res, 200, { ok: true });
    }
    if ((m = /^\/admin\/api\/users\/(\d+)$/.exec(p))) {
      const id = Number(m[1]);
      const u = store.users.byId(id);
      if (!u) return json(res, 404, { error: 'Сотрудник не найден' });
      if (req.method === 'PUT') {
        const b = await readJson(req);
        if (b.role !== undefined && !ROLES[b.role]) return json(res, 400, { error: 'Неверный уровень доступа' });
        if (b.role && b.role !== 'owner' && u.role === 'owner' && store.users.owners() <= 1) return json(res, 400, { error: 'Нельзя убрать последнего владельца' });
        if (b.password && String(b.password).length < 8) return json(res, 400, { error: 'Пароль — минимум 8 символов' });
        store.users.update(id, { name: b.name !== undefined ? String(b.name).slice(0, 80) : undefined, role: b.role, password: b.password ? String(b.password) : undefined });
        store.log.add(sess.login, `изменил сотрудника ${u.login}` + (b.role ? ` → ${ROLES[b.role].label}` : '') + (b.password ? ' (новый пароль)' : ''));
        return json(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') {
        if (id === sess.id) return json(res, 400, { error: 'Нельзя удалить самого себя' });
        if (u.role === 'owner' && store.users.owners() <= 1) return json(res, 400, { error: 'Нельзя удалить последнего владельца' });
        store.users.remove(id);
        store.log.add(sess.login, `удалил сотрудника ${u.login}`);
        return json(res, 200, { ok: true });
      }
    }
  }
  return json(res, 404, { error: 'Не найдено' });
}

// ---------- сервер ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p === '/health') return send(res, 200, 'ok', 'text/plain');
    // журнал нарушений CSP: если браузер что-то заблокировал — видно в логах службы
    if (p === '/csp-report' && req.method === 'POST') {
      const t = await readBody(req, 8192).catch(() => '');
      try {
        const r = JSON.parse(t)['csp-report'] || {};
        console.log('CSP нарушение:', req.headers.host, r['effective-directive'] || r['violated-directive'], r['blocked-uri'], r['document-uri'], (r['source-file'] || '') + ':' + (r['line-number'] || ''));
      } catch { /* мусор не пишем */ }
      res.writeHead(204); return res.end();
    }
    if (p.startsWith('/images/')) return serveImage(req, res, decodeURIComponent(p.slice(8)));
    if (p.startsWith('/internal/')) return await internal(req, res, p);
    if (hostIsAdmin(req)) {
      res.adminCsp = true;
      if ((p === '/' || p === '') && String(req.headers.host || '').toLowerCase().startsWith('admin.')) return redirect(res, '/admin/');
      if (p.startsWith('/admin')) return await admin(req, res, url);
    }
    if (p === '/api/order' && req.method === 'POST') return await siteOrder(req, res);
    if (p === '/' || p === '/index.html') {
      return send(res, 200, siteHtml(), 'text/html; charset=utf-8', { 'Cache-Control': 'no-cache' });
    }
    if (p === '/robots.txt') return send(res, 200, 'User-agent: *\nAllow: /\n', 'text/plain');
    return send(res, 404, '<h1>404</h1><p><a href="/">На главную</a></p>');
  } catch (e) {
    const code = e.code && Number.isInteger(e.code) ? e.code : 500;
    if (code === 500) console.error(e);
    if (!res.headersSent) json(res, code, { error: code === 500 ? 'Ошибка на сервере, попробуйте ещё раз' : e.message });
    else res.end();
  }
});

if (require.main === module) {
  if (store.isEmpty()) {
    store.seed(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8'));
    console.log('База заполнена начальными данными сайта');
  }
  // включение двухфакторного входа: старые сессии (вошедшие без кода) закрываем один раз
  if (!store.meta.get('2fa_sessions_reset')) { store.db.prepare('DELETE FROM sessions').run(); store.meta.set('2fa_sessions_reset', new Date().toISOString()); console.log('2FA: старые сессии закрыты'); }
  setInterval(() => { store.sessions.cleanup(); guard.cleanup(); tfa.pending.cleanup(); dev.cleanup(); srvBot.approvals.cleanup(); }, 3600 * 1000).unref();
  bot.setOnChange(() => { siteCache = null; });
  bot.start().then(i => console.log('Telegram-бот:', i.status, i.username ? '@' + i.username : '', i.lastError || ''));
  srvBot.start().then(i => console.log('Бот сервера:', i.status, i.username ? '@' + i.username : '', i.lastError || ''));
  wa.setNotifier(text => srvBot.notifyOwners(text));
  wa.start();
  console.log('WhatsApp (Evolution API): наблюдение, ключ ' + (wa.keyState().keyOk ? 'задан' : 'не задан') + '. Раздел — в CRM.');
  server.listen(PORT, '127.0.0.1', () => console.log(`Кит: сайт и админка на http://127.0.0.1:${PORT} (админка: ${ADMIN_URL})`));
}

module.exports = { server };
