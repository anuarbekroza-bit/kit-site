'use strict';
// CRM «Кит»: WhatsApp проекта через Evolution API на этом же сервере.
//  • Evolution доступен только изнутри сервера (http://127.0.0.1:8080), из интернета закрыт.
//  • Ключ Evolution API хранится в базе CRM зашифрованным (AES-256-GCM). Мастер-ключ — CRM_SECRET_KEY
//    в /etc/crm/crm.env (64 hex-символа, файл читает только root). В браузер ключ не уходит —
//    только «задан / не задан». Резервные копии базы ключа в открытом виде не содержат.
//  • Уведомление «номер отключился» шлёт сайт «Кит» в бот сервера (там же наблюдение раз в минуту).
const crypto = require('node:crypto');
const { db } = require('./db');
const store = {
  meta: {
    get: (k) => { const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(k); return r ? r.value : ''; },
    set: (k, v) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v ?? ''))
  },
  log: { add: (who, what) => console.log(new Date().toISOString(), 'whatsapp:', who, '—', what) }
};

const EVO_URL = (process.env.EVO_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const INSTANCE = process.env.EVO_INSTANCE || 'kit';
const KEY_META = 'wa_evo_key';

// настройки номера: без истории, без «прочитано», не «в сети» всё время, группы игнорируются
const INSTANCE_SETTINGS = {
  rejectCall: false, groupsIgnore: true, alwaysOnline: false,
  readMessages: false, readStatus: false, syncFullHistory: false,
};

// ---------- шифрование ключа ----------
function masterKey() {
  const s = String(process.env.CRM_SECRET_KEY || '').trim();
  return /^[0-9a-fA-F]{64}$/.test(s) ? Buffer.from(s, 'hex') : null;
}
function encrypt(plain) {
  const mk = masterKey();
  if (!mk) throw Object.assign(new Error('На сервере не задан CRM_SECRET_KEY — ключ негде зашифровать'), { code: 500 });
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
  await evo('DELETE', '/instance/logout/' + INSTANCE).catch(e => { if (e.status !== 400 && e.status !== 404) throw e; });
  store.log.add(by || 'CRM', 'отвязал номер WhatsApp');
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

// ---------- для чатов CRM ----------
// отправить текст в чат (jid берётся только из базы — из чата, где клиент писал сам)
async function sendText(jid, text) {
  const r = await evo('POST', '/message/sendText/' + INSTANCE, { number: jid, text });
  const id = r && r.key && r.key.id;
  if (!id) throw err('WhatsApp не подтвердил отправку', 502);
  return { id, ts: Number(r.messageTimestamp) || Math.floor(Date.now() / 1000) };
}
// фото/голосовое/файл — уже расшифрованные, base64
async function mediaBase64(waId) {
  const r = await evo('POST', '/chat/getBase64FromMediaMessage/' + INSTANCE, { message: { key: { id: waId } }, convertToMp4: false });
  if (!r || !r.base64) throw err('Evolution не отдал файл', 502);
  return { base64: r.base64, mimetype: r.mimetype || '' };
}
// сообщения за промежуток (для догрузки пропущенного), по страницам
async function messagesBetween(fromSec, toSec, page) {
  const r = await evo('POST', '/chat/findMessages/' + INSTANCE, {
    where: { messageTimestamp: { gte: new Date(fromSec * 1000).toISOString(), lte: new Date(toSec * 1000).toISOString() } },
    page, offset: 100,
  });
  const m = (r && r.messages) || {};
  return { records: Array.isArray(m.records) ? m.records : [], pages: Number(m.pages) || 1 };
}
// вебхук номера → CRM (секретный адрес + секретный заголовок)
async function ensureWebhook(url, secret) {
  const want = { enabled: true, url, headers: { 'x-crm-hook': secret }, byEvents: false, base64: false, events: ['MESSAGES_UPSERT', 'SEND_MESSAGE'] };
  const cur = await evo('GET', '/webhook/find/' + INSTANCE).catch(() => null);
  const same = cur && cur.enabled && cur.url === url && cur.headers && cur.headers['x-crm-hook'] === secret &&
    !cur.webhookBase64 && Array.isArray(cur.events) && want.events.every((e) => cur.events.includes(e)) && cur.events.length === want.events.length;
  if (same) return false;
  await evo('POST', '/webhook/set/' + INSTANCE, { webhook: want });
  return true;
}

module.exports = { status, connect, logout, setKey, keyState, INSTANCE, encrypt, decrypt, sendText, mediaBase64, messagesBetween, ensureWebhook,
  _test: { encrypt, decrypt, normNumber } };
