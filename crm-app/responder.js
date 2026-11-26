'use strict';
// CRM «Кит»: ИИ-ответчик в WhatsApp. Берёт инструкцию, знания и лимиты из «Мозга ИИ».
//  Отвечает, только если:
//   • режим «всегда», или «вне рабочего времени» и сейчас нерабочее время (по Астане);
//   • клиент написал сам и последнее сообщение в чате — от клиента;
//   • у клиента нет «Не писать», чат не взял менеджер и менеджер не отвечал последние 30 минут;
//   • не превышены «ответов одному клиенту в день» и дневной лимит расходов.
//  Ждёт 20 секунд после последнего сообщения клиента — на несколько подряд отвечает один раз.
//  Ответ — в карточке с пометкой «🤖 ИИ»; новых сделок не создаёт; в отчёт о скорости менеджеров не идёт.
//  Если ИИ зовёт менеджера — у сделки пометка «нужен менеджер» и уведомление в Telegram.
const { db, tx } = require('./db');
const wa = require('./whatsapp');
const ai = require('./ai');

const DEBOUNCE = Number(process.env.CRM_AI_DEBOUNCE_MS) || 20000;
const HUMAN_QUIET = 30 * 60;           // менеджер отвечал за последние 30 минут — ИИ молчит
const HISTORY = 12;                    // сколько последних сообщений видит ИИ
const MARK = '[[MANAGER]]';
const RESPONDER_RULES = `\n\nСЛУЖЕБНОЕ (для ответчика): если по правилам нужно позвать менеджера (заказ, оплата, наличие, доставка, возврат, скидки, жалоба, фото или голосовое, ответа нет в знаниях) — напиши клиенту, что подключится менеджер, и в самом конце на отдельной строке добавь метку ${MARK}. Клиент её не увидит.`;
const KIND_TEXT = { image: '[клиент прислал фото]', audio: '[клиент прислал голосовое сообщение]', video: '[клиент прислал видео]', document: '[клиент прислал файл]', sticker: '[стикер]', other: '[сообщение, которое нельзя прочитать]' };

const timers = new Map(), busy = new Set();
let notifier = null;
function setNotifier(fn) { notifier = fn; }
const now = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log(new Date().toISOString(), 'ИИ-ответчик:', ...a);

function workingNow(s) {
  const d = new Date(Date.now() + 5 * 3600e3);
  const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
  const hm = d.toISOString().slice(11, 16);
  const days = String(s.work_days || '').split(',');
  return days.includes(String(dow)) && hm >= s.work_from && hm < s.work_to;
}
const dayStart = () => { const d = new Date(Date.now() + 5 * 3600e3); d.setUTCHours(0, 0, 0, 0); return Math.floor((d.getTime() - 5 * 3600e3) / 1000); };

// почему ИИ сейчас не должен отвечать этому клиенту (null — можно)
function reasonNot(clientId) {
  const s = ai.getSettings();
  if (s.mode === 'off') return 'режим «выкл»';
  if (s.mode === 'offhours' && workingNow(s)) return 'рабочее время — отвечают менеджеры';
  if (!ai.keyState().keyOk) return 'нет ключа Claude';
  const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
  if (!c || !c.wa_jid) return 'нет чата';
  if (c.do_not_contact) return '«Не писать этому клиенту»';
  const deal = db.prepare('SELECT * FROM deals WHERE client_id = ? AND is_open = 1').get(clientId);
  if (!deal) return 'нет открытой сделки';
  if (deal.assigned_to) return 'чат взял менеджер';
  const last = db.prepare('SELECT direction, ai FROM wa_messages WHERE client_id = ? AND status = \'ok\' ORDER BY ts DESC, id DESC LIMIT 1').get(clientId);
  if (!last || last.direction !== 'in') return 'клиенту уже ответили';
  if (db.prepare("SELECT 1 FROM wa_messages WHERE client_id = ? AND direction = 'out' AND ai = 0 AND status = 'ok' AND ts > ?").get(clientId, now() - HUMAN_QUIET)) return 'менеджер недавно отвечал';
  const today = db.prepare('SELECT COUNT(*) AS n FROM wa_messages WHERE client_id = ? AND ai = 1 AND ts >= ?').get(clientId, dayStart()).n;
  if (today >= Number(s.per_client_daily)) return 'лимит ответов клиенту на сегодня';
  return null;
}

// вызывается при каждом новом «живом» сообщении клиента
function schedule(clientId) {
  if (ai.getSettings().mode === 'off') return;
  clearTimeout(timers.get(clientId));
  const t = setTimeout(() => { timers.delete(clientId); run(clientId).catch((e) => log('ошибка:', e.message)); }, DEBOUNCE);
  t.unref();
  timers.set(clientId, t);
}

function conversation(clientId) {
  const rows = db.prepare(`SELECT direction, kind, text FROM wa_messages WHERE client_id = ? AND status = 'ok' ORDER BY ts DESC, id DESC LIMIT ?`).all(clientId, HISTORY).reverse();
  const msgs = [];
  for (const r of rows) {
    const role = r.direction === 'in' ? 'user' : 'assistant';
    const text = [r.kind !== 'text' ? KIND_TEXT[r.kind] || '' : '', r.text || ''].filter(Boolean).join(' ').trim() || '…';
    if (msgs.length && msgs[msgs.length - 1].role === role) msgs[msgs.length - 1].content += '\n' + text;
    else msgs.push({ role, content: text });
  }
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  return msgs;
}

async function run(clientId) {
  if (busy.has(clientId)) return schedule(clientId);
  const why = reasonNot(clientId);
  if (why) return { skipped: why };
  busy.add(clientId);
  try {
    const lastIn = db.prepare("SELECT MAX(id) AS id FROM wa_messages WHERE client_id = ? AND direction = 'in'").get(clientId).id;
    const msgs = conversation(clientId);
    if (!msgs.length) return { skipped: 'нет сообщений' };
    let r;
    try { r = await ai.callClaude(ai.systemPrompt() + RESPONDER_RULES, msgs, 500); }
    catch (e) { log('не ответил:', e.message); return { skipped: e.message }; }
    let text = String(r.text || '');
    const handoff = text.includes(MARK);
    text = text.split(MARK).join('').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) return { skipped: 'пустой ответ' };
    // пока ИИ думал: клиент дописал, менеджер взял чат или ответил — не отправляем
    const newer = db.prepare("SELECT MAX(id) AS id FROM wa_messages WHERE client_id = ? AND direction = 'in'").get(clientId).id;
    if (newer !== lastIn) { schedule(clientId); return { skipped: 'клиент дописал — отвечу на всё вместе' }; }
    const again = reasonNot(clientId);
    if (again) return { skipped: again };
    const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
    const deal = db.prepare('SELECT * FROM deals WHERE client_id = ? AND is_open = 1').get(clientId);
    const sent = await wa.sendText(c.wa_jid, text);
    tx(() => {
      const ins = db.prepare(`INSERT OR IGNORE INTO wa_messages (wa_id, client_id, deal_id, direction, source, kind, text, ts, ai)
        VALUES (?, ?, ?, 'out', 'crm', 'text', ?, ?, 1)`).run(sent.id, c.id, deal.id, text, sent.ts);
      // эхо от WhatsApp могло прийти раньше — помечаем его как ответ ИИ и не считаем «первым ответом менеджера»
      if (!ins.changes) db.prepare("UPDATE wa_messages SET ai = 1, source = 'crm', author_id = NULL WHERE wa_id = ?").run(sent.id);
      recomputeFirstReply(deal.id);
      db.prepare('UPDATE deals SET last_at = MAX(COALESCE(last_at, 0), ?) WHERE id = ?').run(sent.ts, deal.id);
      if (handoff) db.prepare('UPDATE deals SET needs_manager = 1 WHERE id = ?').run(deal.id);
    });
    log(`ответил клиенту №${c.id}${handoff ? ' и позвал менеджера' : ''} ($${r.cost_usd.toFixed(4)})`);
    if (handoff && notifier) notifier(deal.id);
    return { sent: true, handoff };
  } finally { busy.delete(clientId); }
}

// «первый ответ» — только ответы людей (не ИИ)
function recomputeFirstReply(dealId) {
  const d = db.prepare('SELECT first_in_at FROM deals WHERE id = ?').get(dealId);
  if (!d || !d.first_in_at) return;
  const r = db.prepare("SELECT MIN(ts) AS t FROM wa_messages WHERE deal_id = ? AND direction = 'out' AND ai = 0 AND status = 'ok' AND ts >= ?").get(dealId, d.first_in_at);
  db.prepare('UPDATE deals SET first_reply_at = ? WHERE id = ?').run(r.t || null, dealId);
}

module.exports = { schedule, run, reasonNot, setNotifier, recomputeFirstReply, workingNow };
