'use strict';
// WhatsApp проекта через Evolution API: здесь — только наблюдение и уведомления в бот сервера.
// Раздел для подключения номера (QR, код, отключение) — в CRM: crm-app/whatsapp.js.
//  • Evolution доступен только изнутри сервера (http://127.0.0.1:8080), из интернета закрыт.
//  • Ключ Evolution API хранится в базе зашифрованным (AES-256-GCM). Мастер-ключ — KIT_SECRET_KEY
//    в /etc/kit/kit.env (64 hex-символа, файл читает только root). В браузер ключ не уходит —
//    только «задан / не задан». Бэкапы базы (в том числе файлом в Telegram) ключа в открытом виде не содержат.
//  • Раз в минуту проверяем подключение; номер отключился — сообщение владельцу в бот сервера.
const crypto = require('crypto');
const store = require('./db');

const EVO_URL = (process.env.EVO_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const INSTANCE = process.env.EVO_INSTANCE || 'kit';
const POLL_MS = Number(process.env.KIT_WA_POLL_MS) || 60 * 1000;
const KEY_META = 'wa_evo_key';

// настройки номера: без истории, без «прочитано», не «в сети» всё время, группы игнорируются
const INSTANCE_SETTINGS = {
  rejectCall: false, groupsIgnore: true, alwaysOnline: false,
  readMessages: false, readStatus: false, syncFullHistory: false,
};

// ---------- шифрование ключа ----------
function masterKey() {
  const s = String(process.env.KIT_SECRET_KEY || '').trim();
  return /^[0-9a-fA-F]{64}$/.test(s) ? Buffer.from(s, 'hex') : null;
}
function encrypt(plain) {
  const mk = masterKey();
  if (!mk) throw Object.assign(new Error('На сервере не задан KIT_SECRET_KEY — ключ негде зашифровать'), { code: 500 });
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', mk, iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}
function decrypt(blob) {
  const mk = masterKey();
  const [v, iv, tag, ct] = String(blob || '').split(':');
  if (!mk || v !== 'v1' || !iv || !tag || !ct) return '';
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', mk, Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
  } catch { return ''; }
}
const apiKey = () => decrypt(store.meta.get(KEY_META));
function keyState() {
  const stored = !!store.meta.get(KEY_META);
  return { secret: !!masterKey(), hasKey: stored, keyOk: stored && !!apiKey() };
}

// ---------- запросы к Evolution ----------
const err = (msg, code = 400) => Object.assign(new Error(msg), { code });
async function evo(method, path, body, key = apiKey()) {
  if (!key) throw err('Ключ Evolution API не задан');
  let r;
  try {
    r = await fetch(EVO_URL + path, {
      method, headers: { apikey: key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(25000),
    });
  } catch { throw err('Evolution API не отвечает. Проверьте сервер (docker).', 502); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) throw err('Evolution API не принял ключ', 502);
  if (!r.ok) {
    const m = j && j.response && j.response.message;
    throw Object.assign(err('Evolution API: ' + (Array.isArray(m) ? m.join('; ') : m || j.message || 'ошибка ' + r.status), 502), { status: r.status });
  }
  return j;
}
async function version() {
  try {
    const r = await fetch(EVO_URL + '/', { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    return j && j.version ? String(j.version) : '';
  } catch { return ''; }
}

async function findInstance() {
  const list = await evo('GET', '/instance/fetchInstances?instanceName=' + encodeURIComponent(INSTANCE)).catch(e => {
    if (e.status === 404) return [];
    throw e;
  });
  return (Array.isArray(list) ? list : []).find(i => (i.name || (i.instance && i.instance.instanceName)) === INSTANCE) || null;
}
async function ensureInstance() {
  let inst = await findInstance();
  if (!inst) {
    const created = await evo('POST', '/instance/create', { instanceName: INSTANCE, integration: 'WHATSAPP-BAILEYS', qrcode: false, ...INSTANCE_SETTINGS });
    store.log.add('сервер', 'создан номер WhatsApp «' + INSTANCE + '» в Evolution API');
    inst = await findInstance() || created;
  }
  await evo('POST', '/settings/set/' + INSTANCE, INSTANCE_SETTINGS).catch(e => console.error('wa settings:', e.message));
  return inst;
}

const phoneOf = jid => { const d = String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, ''); return d ? '+' + d : ''; };

// state: open — подключён, connecting — ждёт QR/код, close — не подключён, none — номер ещё не создан
async function status() {
  const key = keyState();
  const base = { instance: INSTANCE, engine: 'Evolution API', version: await version(), key };
  if (!key.keyOk) return { ...base, state: 'nokey' };
  const inst = await findInstance();
  if (!inst) return { ...base, state: 'none' };
  const st = await evo('GET', '/instance/connectionState/' + INSTANCE).catch(() => null);
  const state = (st && st.instance && st.instance.state) || inst.connectionStatus || 'close';
  return { ...base, state, number: state === 'open' ? phoneOf(inst.ownerJid) : '', name: state === 'open' ? String(inst.profileName || '') : '' };
}

function normNumber(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  return /^\d{11,15}$/.test(d) ? d : '';
}

// подключить: QR (или код привязки, если передан номер). Повторный вызов — свежий QR.
async function connect({ number, refresh } = {}) {
  await ensureInstance();
  const cur = await evo('GET', '/instance/connectionState/' + INSTANCE).catch(() => null);
  if (cur && cur.instance && cur.instance.state === 'open') return { state: 'open' };
  let num = '';
  if (number) { num = normNumber(number); if (!num) throw err('Проверьте номер: код страны и номер, например +7 701 123 45 67'); }
  const q = num ? '?number=' + num : '';
  let r = await evo('GET', '/instance/connect/' + INSTANCE + q);
  if (!r.base64 && !r.pairingCode && (refresh || !num)) {
    // QR не пришёл (старая сессия зависла) — перезапускаем подключение и просим ещё раз
    await evo('POST', '/instance/restart/' + INSTANCE).catch(() => {});
    await new Promise(res => setTimeout(res, 1500));
    r = await evo('GET', '/instance/connect/' + INSTANCE + q);
  }
  if (num && !r.pairingCode) throw err('Код привязки не получен. Попробуйте ещё раз через несколько секунд или подключите по QR.', 502);
  if (!num && !r.base64) throw err('QR пока не готов. Нажмите «Обновить QR» через пару секунд.', 502);
  return { state: 'connecting', qr: num ? '' : r.base64, pairingCode: num ? String(r.pairingCode) : '' };
}

async function logout(by) {
  const inst = await findInstance();
  if (!inst) return { ok: true };
  const cur = await evo('GET', '/instance/connectionState/' + INSTANCE).catch(() => null);
  const wasOpen = !!(cur && cur.instance && cur.instance.state === 'open');
  await evo('DELETE', '/instance/logout/' + INSTANCE).catch(e => { if (e.status !== 400 && e.status !== 404) throw e; });
  last = 'close'; downStrikes = 0; store.meta.set('wa_last_state', 'close');
  if (wasOpen) {
    store.log.add(by || 'админка', 'отвязал номер WhatsApp');
    if (notifier) await notifier('📴 <b>WhatsApp «Кит» отключён</b> — номер отвязал ' + (by || 'сотрудник') + ' в админке.').catch(() => {});
  }
  return { ok: true };
}

async function setKey(key, by) {
  key = String(key || '').trim();
  if (!key) { store.meta.set(KEY_META, ''); return keyState(); }
  if (key.length < 16 || key.length > 256 || /\s/.test(key)) throw err('Ключ выглядит неверно');
  await evo('GET', '/instance/fetchInstances', undefined, key); // проверка: Evolution принимает ключ
  store.meta.set(KEY_META, encrypt(key));
  if (by) store.log.add(by, 'задал ключ Evolution API (хранится зашифрованным)');
  return keyState();
}

// ---------- наблюдение: номер отключился → владельцу в бот сервера ----------
let notifier = null, timer = null, last = null, downStrikes = 0, evoDown = 0;
function setNotifier(fn) { notifier = fn; }
async function tick() {
  if (!keyState().keyOk) return;
  let state;
  try {
    const st = await evo('GET', '/instance/connectionState/' + INSTANCE);
    state = (st && st.instance && st.instance.state) || 'close';
    if (evoDown >= 3 && notifier) await notifier('✅ <b>Evolution API снова отвечает.</b>').catch(() => {});
    evoDown = 0;
  } catch (e) {
    if (e.status === 404) state = 'none';
    else {
      evoDown++;
      if (evoDown === 3 && notifier) await notifier('⚠️ <b>WhatsApp: Evolution API не отвечает</b> уже 3 минуты. Номер может быть недоступен.').catch(() => {});
      return;
    }
  }
  const prev = last === null ? store.meta.get('wa_last_state') || '' : last;
  if (state === 'open') {
    downStrikes = 0;
    if (prev && prev !== 'open' && prev !== 'none' && last !== null && notifier) await notifier('✅ <b>WhatsApp «Кит» подключён.</b>').catch(() => {});
  } else if (prev === 'open') {
    // ждём 2 проверки подряд, чтобы не тревожить из-за секундного переподключения
    downStrikes++;
    if (downStrikes < 2) return;
    downStrikes = 0;
    store.log.add('сервер', 'WhatsApp отключился');
    if (notifier) await notifier('📴 <b>WhatsApp «Кит» отключился.</b>\nЗайдите в CRM (crm.r-agent.kz) → «WhatsApp» и подключите номер заново по QR.').catch(() => {});
  }
  if (state !== last) store.meta.set('wa_last_state', state);
  last = state;
}
function start() {
  if (timer) return;
  timer = setInterval(() => tick().catch(e => console.error('wa monitor:', e.message)), POLL_MS);
  timer.unref();
  setTimeout(() => tick().catch(() => {}), 20000).unref();
}

module.exports = { status, connect, logout, setKey, keyState, start, setNotifier, INSTANCE, _test: { encrypt, decrypt, normNumber, tick } };
