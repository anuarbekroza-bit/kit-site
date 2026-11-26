'use strict';
// CRM «Кит»: свой Telegram-бот для уведомлений о новых клиентах WhatsApp.
//  • Токен вставляет владелец в CRM → «WhatsApp»; хранится в базе зашифрованным (CRM_SECRET_KEY).
//  • Сотрудник подключает свой Telegram по личной одноразовой ссылке (30 минут).
//  • Уведомление: имя клиента и ссылка на карточку (без номера и текста) + кнопка «Взял».
//    «Взял» засчитывается только первому (решает база); у остальных сообщение меняется на «Взял(а): …».
const crypto = require('node:crypto');
const { db } = require('./db');
const wa = require('./whatsapp');
const chats = require('./chats');

const API = process.env.TG_API || 'https://api.telegram.org';
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://crm.r-agent.kz';
const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const NOTIFY_ROLES = ['seller', 'manager', 'owner'];
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const meta = chats.meta;

let token = '', username = '', status = 'off', lastError = '', generation = 0, offset = 0;

async function call(method, params, tok = token) {
  const r = await fetch(`${API}/bot${tok}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params || {}), signal: AbortSignal.timeout(method === 'getUpdates' ? 70000 : 20000) });
  const j = await r.json().catch(() => ({ ok: false, description: 'HTTP ' + r.status }));
  if (!j.ok) throw Object.assign(new Error(j.description || 'Ошибка Telegram'), { tg: j });
  return j.result;
}
const say = (chat, text, markup) => call('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}) });

function info() { return { status, username, lastError, hasToken: !!meta.get('tg_token') }; }

async function start() {
  const my = ++generation;
  token = wa.decrypt(meta.get('tg_token'));
  username = ''; lastError = '';
  if (!token) { status = 'off'; return info(); }
  status = 'starting';
  try {
    const me = await call('getMe');
    username = me.username || '';
    await call('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
    status = 'ok';
    loop(my);
  } catch (e) { status = 'error'; lastError = 'Telegram не принял токен: ' + e.message; }
  return info();
}
async function loop(my) {
  while (my === generation) {
    try {
      const ups = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] });
      for (const u of ups) { offset = u.update_id + 1; await handle(u).catch((e) => console.error('tg:', e.message)); }
    } catch (e) {
      if (my !== generation) return;
      if (e.tg && e.tg.error_code === 409) { status = 'error'; lastError = 'Этот бот уже подключён к другой программе. Создайте для CRM отдельного бота.'; return; }
      if (e.tg && e.tg.error_code === 401) { status = 'error'; lastError = 'Токен больше не действует'; return; }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}
async function configure(newToken, byName) {
  newToken = String(newToken || '').trim();
  if (!newToken) { generation++; meta.set('tg_token', ''); status = 'off'; username = ''; return info(); }
  if (!TOKEN_RE.test(newToken)) throw Object.assign(new Error('Токен выглядит неверно. Он похож на 1234567890:AAH…'), { status: 400 });
  await call('getMe', {}, newToken).catch((e) => { throw Object.assign(new Error('Telegram не принял токен: ' + e.message), { status: 400 }); });
  meta.set('tg_token', wa.encrypt(newToken));
  console.log(new Date().toISOString(), 'tg: бот уведомлений подключён —', byName);
  return start();
}

// ---------- подключение сотрудника ----------
function connectLink(userId) {
  if (status !== 'ok' || !username) return null;
  const code = crypto.randomBytes(16).toString('base64url');
  db.prepare('DELETE FROM tg_codes WHERE user_id = ? OR expires < ?').run(userId, Date.now());
  db.prepare('INSERT INTO tg_codes (hash, user_id, expires) VALUES (?, ?, ?)').run(sha(code), userId, Date.now() + 30 * 60 * 1000);
  return `https://t.me/${username}?start=${code}`;
}
function myLinks(userId) { return db.prepare('SELECT chat_id, tg_name, created_at FROM tg_links WHERE user_id = ?').all(userId); }
function unlinkUser(userId) { return db.prepare('DELETE FROM tg_links WHERE user_id = ?').run(userId).changes; }
const userByChat = (chat) => db.prepare('SELECT u.id, u.name, u.role, u.active FROM tg_links l JOIN users u ON u.id = l.user_id WHERE l.chat_id = ?').get(String(chat));

async function handle(u) {
  if (u.callback_query) return onCallback(u.callback_query);
  const m = u.message;
  if (!m || !m.chat || m.chat.type !== 'private') return;
  const text = String(m.text || '');
  const sm = /^\/start\s+([A-Za-z0-9_-]{10,64})$/.exec(text);
  if (sm) {
    const r = db.prepare('SELECT user_id, expires FROM tg_codes WHERE hash = ?').get(sha(sm[1]));
    db.prepare('DELETE FROM tg_codes WHERE hash = ?').run(sha(sm[1]));
    if (!r || r.expires < Date.now()) return say(m.chat.id, 'Ссылка устарела. Откройте CRM → «Сделки» → «Подключить мой Telegram» ещё раз.');
    const name = [m.from && m.from.first_name, m.from && m.from.last_name].filter(Boolean).join(' ') || (m.from && m.from.username) || '';
    db.prepare('INSERT INTO tg_links (chat_id, user_id, tg_name) VALUES (?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET user_id = excluded.user_id, tg_name = excluded.tg_name')
      .run(String(m.chat.id), r.user_id, name.slice(0, 60));
    const u2 = db.prepare('SELECT name FROM users WHERE id = ?').get(r.user_id);
    return say(m.chat.id, `✅ Готово, ${esc(u2 ? u2.name : '')}! Сюда будут приходить новые клиенты из WhatsApp с кнопкой «Взял».`);
  }
  const user = userByChat(m.chat.id);
  return say(m.chat.id, user ? 'Я присылаю новых клиентов из WhatsApp. Переписка — в CRM, раздел «Чаты»: ' + PUBLIC_URL + '/#/chats'
    : 'Чтобы получать уведомления, откройте CRM → «Сделки» → «Подключить мой Telegram».');
}

async function onCallback(cq) {
  const ans = (text) => call('answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: false }).catch(() => {});
  const m = /^take:(\d+)$/.exec(String(cq.data || ''));
  if (!m) return ans('');
  const user = userByChat(cq.message && cq.message.chat.id);
  if (!user || !user.active || !NOTIFY_ROLES.includes(user.role)) return ans('Нет доступа');
  try {
    const r = chats.take(user, Number(m[1]));
    await ans(r.already ? 'Эта сделка уже ваша' : 'Сделка ваша ✅');
    await markTaken(Number(m[1]));
  } catch (e) { await ans(e.message); }
}

// у всех, кому пришло уведомление: «Взял(а): Имя»
async function markTaken(dealId) {
  const d = db.prepare('SELECT d.id, c.name AS client, u.name AS taker FROM deals d JOIN clients c ON c.id = d.client_id LEFT JOIN users u ON u.id = d.assigned_to WHERE d.id = ?').get(dealId);
  if (!d || !d.taker || status !== 'ok') return;
  for (const s of db.prepare('SELECT chat_id, message_id FROM tg_sent WHERE deal_id = ?').all(dealId)) {
    await call('editMessageText', { chat_id: s.chat_id, message_id: s.message_id, parse_mode: 'HTML', disable_web_page_preview: true,
      text: `💬 Клиент из WhatsApp: <b>${esc(d.client || 'Без имени')}</b>\n✅ Взял(а): <b>${esc(d.taker)}</b>\n<a href="${PUBLIC_URL}/#/chaty/${d.id}">Открыть карточку</a>`,
      reply_markup: { inline_keyboard: [] } }).catch(() => {});
  }
}

function recipients() {
  return db.prepare(`SELECT l.chat_id FROM tg_links l JOIN users u ON u.id = l.user_id
    WHERE u.active = 1 AND u.role IN (${NOTIFY_ROLES.map(() => '?').join(',')})`).all(...NOTIFY_ROLES);
}
// новый клиент: имя и ссылка на карточку — без номера и текста
async function notifyDeal(dealId) {
  if (status !== 'ok') return 0;
  const d = db.prepare('SELECT d.id, d.assigned_to, c.name FROM deals d JOIN clients c ON c.id = d.client_id WHERE d.id = ?').get(dealId);
  if (!d || d.assigned_to) return 0;
  let n = 0;
  for (const r of recipients()) {
    try {
      const msg = await say(r.chat_id, `💬 <b>Новый клиент в WhatsApp</b>\n${esc(d.name || 'Без имени')} · сделка №${d.id}\n<a href="${PUBLIC_URL}/#/chaty/${d.id}">Открыть карточку</a>`,
        { inline_keyboard: [[{ text: '✋ Взял', callback_data: 'take:' + d.id }]] });
      db.prepare('INSERT OR REPLACE INTO tg_sent (deal_id, chat_id, message_id) VALUES (?, ?, ?)').run(d.id, r.chat_id, msg.message_id);
      n++;
    } catch (e) { if (e.tg && e.tg.error_code === 403) db.prepare('DELETE FROM tg_links WHERE chat_id = ?').run(r.chat_id); }
  }
  return n;
}
// ИИ позвал менеджера: имя и ссылка, без номера и текста; «Взял», если чат ещё ничей
async function notifyHandoff(dealId) {
  if (status !== 'ok') return 0;
  const d = db.prepare('SELECT d.id, d.client_id, d.assigned_to, c.name FROM deals d JOIN clients c ON c.id = d.client_id WHERE d.id = ?').get(dealId);
  if (!d) return 0;
  let n = 0;
  for (const r of recipients()) {
    try {
      const msg = await say(r.chat_id, `🙋 <b>ИИ позвал менеджера</b>\n${esc(d.name || 'Без имени')} · сделка №${d.id}\n<a href="${PUBLIC_URL}/#/chats/${d.client_id}">Открыть чат</a>`,
        d.assigned_to ? undefined : { inline_keyboard: [[{ text: '✋ Взял', callback_data: 'take:' + d.id }]] });
      if (!d.assigned_to) db.prepare('INSERT OR REPLACE INTO tg_sent (deal_id, chat_id, message_id) VALUES (?, ?, ?)').run(d.id, r.chat_id, msg.message_id);
      n++;
    } catch (e) { if (e.tg && e.tg.error_code === 403) db.prepare('DELETE FROM tg_links WHERE chat_id = ?').run(r.chat_id); }
  }
  return n;
}
async function notifySummary(count) {
  if (status !== 'ok') return 0;
  let n = 0;
  for (const r of recipients()) {
    await say(r.chat_id, `📥 <b>Пока CRM не принимала сообщения, написали новые клиенты: ${count}.</b>\nОни уже в CRM — раздел «Чаты».\n<a href="${PUBLIC_URL}/#/chats">Открыть чаты</a>`)
      .then(() => n++).catch(() => {});
  }
  return n;
}

module.exports = { start, configure, info, connectLink, myLinks, unlinkUser, notifyDeal, notifySummary, notifyHandoff, markTaken };
