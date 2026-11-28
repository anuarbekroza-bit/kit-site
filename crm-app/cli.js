'use strict';
// Служебные команды CRM «Кит» (запускаются на сервере):
//   node cli.js owner "Имя"      — создать владельца (если нет) и выдать ссылку для пароля
//   node cli.js invite <id>      — новая ссылка для пароля сотруднику
//   node cli.js backup           — копия базы в /var/backups/crm, хранится 14 последних
//   node cli.js clear-demo       — удалить демо-товары и демо-продажи перед запуском
//   node cli.js wa-key [--if-empty] — сохранить ключ Evolution API (из stdin, хранится зашифрованным)
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db, tx, migrate, isDemo } = require('./db');

const PUBLIC_URL = process.env.PUBLIC_URL || 'https://crm.r-agent.kz';
const BACKUP_DIR = process.env.CRM_BACKUP_DIR || '/var/backups/crm';
const KEEP = 14;

migrate();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function invite(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('UPDATE invites SET used = 1 WHERE user_id = ? AND used = 0').run(userId);
  db.prepare("INSERT INTO invites (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+2 days'))").run(sha256(token), userId);
  return `${PUBLIC_URL}/#/invite/${token}`;
}

const [cmd, arg] = process.argv.slice(2);

if (cmd === 'owner') {
  let u = db.prepare("SELECT id, name FROM users WHERE role = 'owner' AND active = 1 ORDER BY id LIMIT 1").get();
  if (!u) {
    const name = (arg || 'Владелец').slice(0, 60);
    const id = Number(db.prepare("INSERT INTO users (name, role) VALUES (?, 'owner')").run(name).lastInsertRowid);
    u = { id, name };
  }
  console.log(`Владелец: ${u.name} (id ${u.id})`);
  console.log(`Ссылка для создания пароля (действует 2 дня): ${invite(u.id)}`);
} else if (cmd === 'invite') {
  const id = Number(arg);
  const u = db.prepare('SELECT id, name FROM users WHERE id = ? AND active = 1').get(id);
  if (!u) { console.error('Сотрудник не найден'); process.exit(1); }
  console.log(`${u.name}: ${invite(u.id)}`);
} else if (cmd === 'backup') {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})/, '$1-');
  const file = path.join(BACKUP_DIR, `crm-${stamp}.db`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  fs.chmodSync(file, 0o600);
  const all = fs.readdirSync(BACKUP_DIR).filter((f) => /^crm-.*\.db$/.test(f)).sort();
  for (const f of all.slice(0, Math.max(0, all.length - KEEP))) fs.unlinkSync(path.join(BACKUP_DIR, f));
  console.log(`Копия: ${file}`);
} else if (cmd === '2fa-off') {
  const u = db.prepare('SELECT id, login FROM users WHERE login = ?').get(String(arg || '').toLowerCase());
  if (!u) { console.error('CRM: логин не найден'); process.exit(1); }
  require('./twofa').create(db, '', 'CRM Кит').disable(u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  console.log('CRM: Google Authenticator сброшен для ' + u.login + ' — при следующем входе настройте заново');
} else if (cmd === 'unlock') {
  console.log('CRM: блокировка входа снята (' + require('./loginguard').create(db).unlock() + ' записей)');
} else if (cmd === 'clear-demo') {
  if (!isDemo()) { console.log('Демо-данных нет.'); process.exit(0); }
  tx(() => {
    for (const t of ['stock_moves', 'sale_items', 'sales', 'receipt_items', 'receipts', 'variants', 'products', 'categories', 'suppliers']) {
      db.exec(`DELETE FROM ${t}`);
    }
    db.prepare("DELETE FROM meta WHERE key = 'demo'").run();
  });
  console.log('Демо-данные удалены. Сотрудники сохранены.');
} else if (cmd === 'wa-key') {
  const wa = require('./whatsapp');
  if (process.argv.includes('--if-empty') && wa.keyState().hasKey) { console.log('Ключ Evolution API уже задан — не трогаю'); process.exit(0); }
  const key = fs.readFileSync(0, 'utf8').trim();
  wa.setKey(key, 'сервер').then((k) => { console.log('Ключ Evolution API: ' + (k.keyOk ? 'сохранён (зашифрован)' : 'не сохранён')); process.exit(k.keyOk ? 0 : 1); })
    .catch((e) => { console.error('Ключ не сохранён: ' + e.message); process.exit(1); });
} else {
  console.log('Команды: owner "Имя" | invite <id> | backup | unlock | 2fa-off <логин> | clear-demo | wa-key');
  process.exit(cmd ? 1 : 0);
}
