'use strict';
// CRM «Кит»: WhatsApp-переписка → клиенты и сделки.
//  • Evolution шлёт каждое сообщение на секретный адрес https://crm.r-agent.kz/api/wa-hook/<секрет>
//    с секретным заголовком x-crm-hook. Без обоих секретов запрос отклоняется.
//  • Одно сообщение — одна запись (уникальный wa_id в базе). Один открытый диалог на клиента (уникальный индекс).
//  • Свои исходящие (из CRM, с телефона проекта) — в карточку как ответ, сделок не создают.
//  • Старая история (старше суток) — без сделок; пачка пропущенного — одно общее уведомление.
//  • После запуска и раз в 10 минут добираем пропущенное из Evolution (без дублей).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { db, tx, DATA_DIR } = require('./db');
const wa = require('./whatsapp');
const responder = require('./responder');

const PUBLIC_URL = process.env.PUBLIC_URL || 'https://crm.r-agent.kz';
const HOOK_SECRET = String(process.env.CRM_WA_HOOK_SECRET || '');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const MAX_MEDIA = 16 * 1024 * 1024;
const LIVE_SEC = 10 * 60;          // моложе 10 минут — «живое» сообщение, уведомление сразу
const HISTORY_SEC = 24 * 3600;     // старше суток — история: в карточку, без новой сделки
const SYNC_EVERY = Number(process.env.CRM_WA_SYNC_MS) || 10 * 60 * 1000;
const STAGES = { new: 'Новая', work: 'В работе', pay: 'Ждём оплату', won: 'Продано', lost: 'Отказ' };

let notifier = null;               // tg.notifyDeal / tg.notifySummary
function setNotifier(n) { notifier = n; }
const now = () => Math.floor(Date.now() / 1000);
const meta = {
  get: (k) => { const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(k); return r ? r.value : ''; },
  set: (k, v) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v))
};
const log = (...a) => console.log(new Date().toISOString(), 'chats:', ...a);

// ---------- разбор сообщения Evolution ----------
function normPhone(jid) {
  let d = String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  return /^\d{10,15}$/.test(d) ? '+' + d : null;
}
const WRAPPERS = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'documentWithCaptionMessage'];
const IGNORE = ['reactionMessage', 'protocolMessage', 'editedMessage', 'pollUpdateMessage', 'senderKeyDistributionMessage', 'keepInChatMessage', 'pinInChatMessage'];
function toNum(v) {
  if (v && typeof v === 'object' && 'low' in v) return Number(v.low) >>> 0;
  return Number(v) || 0;
}
function parse(rec) {
  const key = rec && rec.key;
  if (!key || !key.id) return null;
  const jids = [key.remoteJid, key.remoteJidAlt].filter((j) => typeof j === 'string' && j);
  if (!jids.length || jids.some((j) => /@g\.us$|@broadcast$|@newsletter$|^status@/.test(j))) return null; // группы, статусы, рассылки
  const phoneJid = jids.find((j) => j.endsWith('@s.whatsapp.net'));
  const lidJid = jids.find((j) => j.endsWith('@lid'));
  if (!phoneJid && !lidJid) return null;
  let m = rec.message || {};
  for (let i = 0; i < 4; i++) { const w = WRAPPERS.find((x) => m[x] && m[x].message); if (!w) break; m = m[w].message; }
  const keys = Object.keys(m).filter((k) => k !== 'messageContextInfo');
  if (!keys.length || keys.some((k) => IGNORE.includes(k))) return null; // реакции, правки, удаления, служебные
  let kind = 'other', text = '', media = null;
  if (m.conversation != null) { kind = 'text'; text = m.conversation; }
  else if (m.extendedTextMessage) { kind = 'text'; text = m.extendedTextMessage.text || ''; }
  else if (m.imageMessage) { kind = 'image'; text = m.imageMessage.caption || ''; media = m.imageMessage; }
  else if (m.audioMessage) { kind = 'audio'; media = m.audioMessage; }
  else if (m.videoMessage) { kind = 'video'; text = m.videoMessage.caption || ''; media = m.videoMessage; }
  else if (m.documentMessage) { kind = 'document'; text = m.documentMessage.caption || m.documentMessage.fileName || ''; media = m.documentMessage; }
  else if (m.stickerMessage) { kind = 'sticker'; media = m.stickerMessage; }
  else if (m.locationMessage) { kind = 'text'; text = '📍 Геолокация' + (m.locationMessage.degreesLatitude ? `: ${m.locationMessage.degreesLatitude}, ${m.locationMessage.degreesLongitude}` : ''); }
  else if (m.contactMessage || m.contactsArrayMessage) { kind = 'text'; text = '👤 Контакт: ' + ((m.contactMessage && m.contactMessage.displayName) || 'несколько'); }
  else { kind = 'other'; text = 'Сообщение такого типа CRM пока не показывает — посмотрите в телефоне.'; }
  return {
    waId: String(key.id).slice(0, 128), fromMe: !!key.fromMe,
    phone: phoneJid ? normPhone(phoneJid) : null, lid: lidJid || null, jid: phoneJid || lidJid,
    pushName: key.fromMe ? '' : String(rec.pushName || '').slice(0, 80),
    kind, text: String(text || '').slice(0, 10000),
    media: media ? { mime: String(media.mimetype || '').split(';')[0].slice(0, 80), size: toNum(media.fileLength), seconds: toNum(media.seconds) } : null,
    ts: toNum(rec.messageTimestamp) || now(),
  };
}

// ---------- клиент: один человек — один клиент ----------
function findOrCreateClient(p) {
  const byPhone = p.phone ? db.prepare('SELECT * FROM clients WHERE phone = ?').get(p.phone) : null;
  const byLid = p.lid ? db.prepare('SELECT * FROM clients WHERE wa_lid = ?').get(p.lid) : null;
  let c = byPhone || byLid;
  if (byPhone && byLid && byPhone.id !== byLid.id) {
    // спорно: номер у одного клиента, WhatsApp-ID — у другого. Не склеиваем, отмечаем руководителю.
    const note = (a, b) => `Возможно, это тот же человек, что и клиент №${b.id}${b.name ? ' «' + b.name + '»' : ''}: совпали номер и WhatsApp-ID. Проверьте.`;
    db.prepare('UPDATE clients SET review_note = ? WHERE id = ?').run(note(byPhone, byLid), byPhone.id);
    db.prepare('UPDATE clients SET review_note = ? WHERE id = ?').run(note(byLid, byPhone), byLid.id);
    c = byPhone;
  }
  if (!c) {
    const id = Number(db.prepare('INSERT INTO clients (name, phone, wa_lid, wa_jid) VALUES (?, ?, ?, ?)')
      .run(p.pushName || '', p.phone, p.lid, p.jid).lastInsertRowid);
    return db.prepare('SELECT * FROM clients WHERE id = ?').get(id);
  }
  const upd = {};
  if (p.phone && !c.phone && !db.prepare('SELECT id FROM clients WHERE phone = ?').get(p.phone)) upd.phone = p.phone;
  if (p.lid && !c.wa_lid && !db.prepare('SELECT id FROM clients WHERE wa_lid = ?').get(p.lid)) upd.wa_lid = p.lid;
  if (!c.name && p.pushName) upd.name = p.pushName;
  if (!p.fromMe && p.jid && c.wa_jid !== p.jid && (p.jid.endsWith('@s.whatsapp.net') || !c.wa_jid)) upd.wa_jid = p.jid;
  const k = Object.keys(upd);
  if (k.length) db.prepare(`UPDATE clients SET ${k.map((x) => x + ' = ?').join(', ')} WHERE id = ?`).run(...k.map((x) => upd[x]), c.id);
  return { ...c, ...upd };
}

// ---------- запись сообщения ----------
// mode: 'live' — пришло вебхуком; 'sync' — добрали из Evolution после простоя
function ingest(rec, mode) {
  const p = parse(rec);
  if (!p) return { skipped: true };
  if (db.prepare('SELECT 1 FROM wa_messages WHERE wa_id = ?').get(p.waId)) return { duplicate: true };
  const age = now() - p.ts;
  const out = tx(() => {
    const client = findOrCreateClient(p);
    let deal = db.prepare('SELECT * FROM deals WHERE client_id = ? AND is_open = 1').get(client.id);
    let created = false;
    if (!p.fromMe && !deal && age <= HISTORY_SEC) {
      const id = Number(db.prepare("INSERT INTO deals (client_id, stage, source, first_in_at, last_at) VALUES (?, 'new', 'whatsapp', ?, ?)")
        .run(client.id, p.ts, p.ts).lastInsertRowid);
      deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(id);
      created = true;
    }
    const tooBig = p.media && p.media.size > MAX_MEDIA;
    const ins = db.prepare(`INSERT OR IGNORE INTO wa_messages (wa_id, client_id, deal_id, direction, source, kind, text, media_mime, media_size, media_seconds, media_status, ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(p.waId, client.id, deal ? deal.id : null, p.fromMe ? 'out' : 'in', p.fromMe ? 'phone' : 'client',
      p.kind, p.text, p.media ? p.media.mime : null, p.media ? p.media.size : null, p.media ? p.media.seconds : null,
      p.media ? (tooBig ? 'too_big' : 'pending') : 'none', p.ts);
    if (!ins.changes) return { duplicate: true };
    if (deal) {
      if (!p.fromMe && !deal.first_in_at) db.prepare('UPDATE deals SET first_in_at = ? WHERE id = ?').run(p.ts, deal.id);
      if (p.fromMe && deal.first_in_at && !deal.first_reply_at && p.ts >= deal.first_in_at) db.prepare('UPDATE deals SET first_reply_at = ? WHERE id = ?').run(p.ts, deal.id);
      db.prepare('UPDATE deals SET last_at = MAX(COALESCE(last_at, 0), ?) WHERE id = ?').run(p.ts, deal.id);
    }
    if (p.ts > Number(meta.get('wa_last_ts') || 0)) meta.set('wa_last_ts', p.ts);
    return { id: Number(ins.lastInsertRowid), dealId: deal ? deal.id : null, clientId: client.id, created, media: !!p.media && !tooBig };
  });
  if (out.media) queueMedia();
  // ИИ-ответчик: только на свежие сообщения клиента (не на историю и не на догрузку после простоя)
  if (out.id && !p.fromMe && out.dealId && mode === 'live' && age <= LIVE_SEC) responder.schedule(out.clientId);
  if (out.created && notifier) {
    if (mode === 'live' && age <= LIVE_SEC) notifier.deal(out.dealId);
    else batchAdd(out.dealId);
  }
  return out;
}

// пачка: несколько новых сделок из догрузки → одно общее уведомление
let batch = [], batchTimer = null;
function batchAdd(dealId) {
  batch.push(dealId);
  if (batchTimer) return;
  batchTimer = setTimeout(() => {
    const ids = batch; batch = []; batchTimer = null;
    if (!notifier || !ids.length) return;
    if (ids.length === 1) notifier.deal(ids[0]);
    else notifier.summary(ids.length);
  }, Number(process.env.CRM_WA_BATCH_MS) || 20000);
  batchTimer.unref();
}

// ---------- вебхук ----------
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too big'), { status: 413 })); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
async function handleHook(req, res, pathname) {
  const reply = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const secret = pathname.slice('/api/wa-hook/'.length);
  if (HOOK_SECRET.length < 32 || req.method !== 'POST' || !safeEq(secret, HOOK_SECRET) || !safeEq(req.headers['x-crm-hook'] || '', HOOK_SECRET)) {
    return reply(404, { error: 'Не найдено' });
  }
  let body;
  try { body = JSON.parse(await readRaw(req, 2 * 1024 * 1024)); } catch (e) { return reply(e.status || 400, { error: 'bad' }); }
  const ev = String(body.event || '').toLowerCase().replace(/_/g, '.');
  if (body.instance && body.instance !== wa.INSTANCE) return reply(200, { ok: true, ignored: 'instance' });
  if (ev !== 'messages.upsert' && ev !== 'send.message') return reply(200, { ok: true, ignored: ev });
  const items = Array.isArray(body.data) ? body.data : [body.data];
  try {
    for (const it of items.slice(0, 200)) ingest(it, 'live');
    return reply(200, { ok: true });
  } catch (e) {
    log('ошибка записи сообщения:', e.message);
    return reply(500, { error: 'retry' }); // Evolution повторит
  }
}

// ---------- догрузка пропущенного ----------
let syncing = false;
async function sync(reason) {
  if (syncing || !wa.keyState().keyOk) return { skipped: true };
  syncing = true;
  try {
    const to = now() - 60; // самые свежие придут вебхуком
    let from = Number(meta.get('wa_last_ts') || 0);
    if (!from) { meta.set('wa_last_ts', to); return { first: true }; } // первый запуск: старую историю не тянем
    from = Math.max(from - 300, to - 7 * 24 * 3600);
    if (from >= to) return { nothing: true };
    let page = 1, pages = 1, got = 0, added = 0;
    const all = [];
    do {
      const r = await wa.messagesBetween(from, to, page);
      pages = Math.min(r.pages, 50);
      all.push(...r.records);
      page++;
    } while (page <= pages);
    all.sort((a, b) => toNum(a.messageTimestamp) - toNum(b.messageTimestamp));
    for (const rec of all) { got++; const o = ingest(rec, 'sync'); if (o && o.id) added++; }
    if (added) log(`догрузка (${reason}): найдено ${got}, новых ${added}`);
    return { got, added };
  } catch (e) {
    log('догрузка не удалась:', e.message);
    return { error: e.message };
  } finally { syncing = false; }
}

// ---------- фото, голосовые, файлы ----------
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/3gpp': '3gp',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'application/pdf': 'pdf' };
let mediaBusy = false, mediaAgain = false;
function queueMedia() { if (mediaBusy) { mediaAgain = true; return; } setImmediate(runMedia); }
function ffmpegToM4a(src, dst) {
  return new Promise((resolve, reject) => execFile('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, '-vn', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', dst],
    { timeout: 60000 }, (e) => (e ? reject(e) : resolve())));
}
async function runMedia() {
  if (mediaBusy) return;
  mediaBusy = true;
  try {
    fs.mkdirSync(MEDIA_DIR, { recursive: true, mode: 0o700 });
    for (;;) {
      mediaAgain = false;
      const list = db.prepare("SELECT id, wa_id, kind, media_mime FROM wa_messages WHERE media_status = 'pending' ORDER BY id LIMIT 20").all();
      if (!list.length) break;
      for (const m of list) {
        try {
          const r = await wa.mediaBase64(m.wa_id);
          const buf = Buffer.from(r.base64, 'base64');
          if (buf.length > MAX_MEDIA) { db.prepare("UPDATE wa_messages SET media_status = 'too_big', media_size = ? WHERE id = ?").run(buf.length, m.id); continue; }
          const mime = (r.mimetype || m.media_mime || 'application/octet-stream').split(';')[0];
          const base = crypto.createHash('sha256').update(m.wa_id).digest('hex').slice(0, 32);
          let file = base + '.' + (EXT[mime] || 'bin'), outMime = mime;
          fs.writeFileSync(path.join(MEDIA_DIR, file), buf, { mode: 0o600 });
          if (m.kind === 'audio' && mime !== 'audio/mp4' && mime !== 'audio/mpeg') {
            // голосовые WhatsApp (ogg/opus) → m4a: играют и в браузере, и на iPhone
            try { await ffmpegToM4a(path.join(MEDIA_DIR, file), path.join(MEDIA_DIR, base + '.m4a')); fs.unlinkSync(path.join(MEDIA_DIR, file)); file = base + '.m4a'; outMime = 'audio/mp4'; }
            catch (e) { log('голосовое не перекодировано:', e.message); }
          }
          db.prepare("UPDATE wa_messages SET media_status = 'ok', media_path = ?, media_mime = ?, media_size = ? WHERE id = ?")
            .run(file, outMime, fs.statSync(path.join(MEDIA_DIR, file)).size, m.id);
        } catch (e) {
          const tries = Number(meta.get('media_try_' + m.id) || 0) + 1;
          meta.set('media_try_' + m.id, tries);
          if (tries >= 3) db.prepare("UPDATE wa_messages SET media_status = 'failed' WHERE id = ?").run(m.id);
          log('файл не получен:', e.message);
          if (tries < 3) { mediaAgain = false; setTimeout(queueMedia, 30000).unref(); return; }
        }
      }
      if (!mediaAgain && list.length < 20) break;
    }
  } finally { mediaBusy = false; if (mediaAgain) setImmediate(runMedia); }
}
function mediaFile(m) { return m.media_path ? path.join(MEDIA_DIR, path.basename(m.media_path)) : null; }

// ---------- права ----------
// ничью сделку видят все менеджеры; взятую — тот, кто взял, руководитель и владелец
function canSee(user, deal, all) { return all || deal.assigned_to == null || deal.assigned_to === user.id; }
function canWrite(user, deal, all) { return all || deal.assigned_to === user.id; }

// ---------- отправка ответа ----------
async function reply(user, dealId, text, all) {
  const deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(dealId);
  if (!deal) throw Object.assign(new Error('Сделка не найдена'), { status: 404 });
  if (!canWrite(user, deal, all)) throw Object.assign(new Error(deal.assigned_to ? 'Эту сделку ведёт другой сотрудник' : 'Сначала нажмите «Взял»'), { status: 403 });
  const c = db.prepare('SELECT * FROM clients WHERE id = ?').get(deal.client_id);
  if (c.do_not_contact) throw Object.assign(new Error('Клиент отмечен «Не писать»'), { status: 403 });
  // писать можно только в чат, где клиент писал сам
  if (!c.wa_jid || !db.prepare("SELECT 1 FROM wa_messages WHERE client_id = ? AND direction = 'in'").get(c.id)) {
    throw Object.assign(new Error('Клиент ещё не писал нам — отправить нельзя'), { status: 403 });
  }
  text = String(text || '').trim();
  if (!text) throw Object.assign(new Error('Напишите ответ'), { status: 400 });
  if (text.length > 4000) throw Object.assign(new Error('Слишком длинное сообщение'), { status: 400 });
  try {
    const r = await wa.sendText(c.wa_jid, text);
    tx(() => {
      const ins = db.prepare(`INSERT OR IGNORE INTO wa_messages (wa_id, client_id, deal_id, direction, source, author_id, kind, text, ts)
        VALUES (?, ?, ?, 'out', 'crm', ?, 'text', ?, ?)`).run(r.id, c.id, deal.id, user.id, text, r.ts);
      // вебхук мог прийти раньше ответа Evolution — отметим, что это ответ из CRM
      if (!ins.changes) db.prepare("UPDATE wa_messages SET source = 'crm', author_id = ?, deal_id = COALESCE(deal_id, ?) WHERE wa_id = ?").run(user.id, deal.id, r.id);
      if (deal.first_in_at && !deal.first_reply_at) db.prepare('UPDATE deals SET first_reply_at = ? WHERE id = ?').run(r.ts, deal.id);
      db.prepare('UPDATE deals SET needs_manager = 0 WHERE id = ?').run(deal.id);
      db.prepare('UPDATE deals SET last_at = MAX(COALESCE(last_at, 0), ?) WHERE id = ?').run(r.ts, deal.id);
    });
    return { ok: true };
  } catch (e) {
    db.prepare(`INSERT INTO wa_messages (client_id, deal_id, direction, source, author_id, kind, text, status, error, ts)
      VALUES (?, ?, 'out', 'crm', ?, 'text', ?, 'failed', ?, ?)`).run(c.id, deal.id, user.id, text, String(e.message).slice(0, 300), now());
    throw Object.assign(new Error('Не отправлено: ' + e.message), { status: 502 });
  }
}

// взять сделку: засчитывается только первому (решает база)
function take(user, dealId) {
  const r = db.prepare("UPDATE deals SET assigned_to = ?, taken_at = datetime('now'), stage = CASE WHEN stage = 'new' THEN 'work' ELSE stage END WHERE id = ? AND assigned_to IS NULL AND is_open = 1")
    .run(user.id, dealId);
  if (r.changes) return { ok: true };
  const d = db.prepare('SELECT d.assigned_to, d.is_open, u.name FROM deals d LEFT JOIN users u ON u.id = d.assigned_to WHERE d.id = ?').get(dealId);
  if (!d) throw Object.assign(new Error('Сделка не найдена'), { status: 404 });
  if (d.assigned_to === user.id) return { ok: true, already: true };
  throw Object.assign(new Error(d.assigned_to ? `Уже взял(а): ${d.name}` : 'Сделка закрыта'), { status: 409 });
}

function start() {
  setTimeout(() => sync('запуск').then(() => queueMedia()), Number(process.env.CRM_WA_START_SYNC_MS) || 8000).unref();
  setInterval(() => sync('по расписанию'), SYNC_EVERY).unref();
  setInterval(queueMedia, 5 * 60 * 1000).unref();
}

module.exports = { handleHook, ingest, sync, start, setNotifier, reply, take, canSee, canWrite, mediaFile, STAGES, parse, normPhone, meta };
