'use strict';
// Служебные команды (запускаются на сервере):
//   node cli.js init                 — создать базу и заполнить данными сайта (если пустая)
//   node cli.js owner                — создать/обновить владельца (логин и пароль читаются из stdin, по строке)
//   node cli.js setup-link           — одноразовая ссылка (24 ч), чтобы задать логин и пароль владельца в браузере
//   node cli.js render > index.html  — вывести HTML сайта
//   node cli.js backup               — копия базы в папку backups
//   node cli.js wa-key [--if-empty]  — сохранить ключ Evolution API (читается из stdin, хранится зашифрованным)
const fs = require('fs');
const path = require('path');
const store = require('./db');

const cmd = process.argv[2];

if (cmd === 'init') {
  if (store.isEmpty()) {
    store.seed(fs.readFileSync(path.join(__dirname, 'seed.json'), 'utf8'));
    console.log('База создана и заполнена данными сайта');
  } else console.log('База уже есть — данные не трогаю');
} else if (cmd === 'owner') {
  const lines = fs.readFileSync(0, 'utf8').split(/\r?\n/);
  const login = String(lines[0] || '').trim().toLowerCase();
  const pass = String(lines[1] || '');
  const name = String(lines[2] || '').trim() || login;
  if (!/^[a-z0-9._-]{3,32}$/.test(login)) { console.error('Логин: 3–32 латинские буквы или цифры'); process.exit(1); }
  if (pass.length < 8) { console.error('Пароль: минимум 8 символов'); process.exit(1); }
  const u = store.users.byLogin(login);
  if (u) { store.users.update(u.id, { password: pass, role: 'owner' }); console.log('Пароль владельца обновлён: ' + login); }
  else { store.users.create(login, name, 'owner', pass); console.log('Владелец создан: ' + login); }
  store.log.add('сервер', 'владелец ' + login + ' создан/обновлён через консоль');
} else if (cmd === 'setup-link') {
  const base = (process.env.ADMIN_URL || 'https://admin.r-agent.kz').replace(/\/$/, '');
  console.log(base + '/admin/setup?t=' + store.setupLinks.create());
} else if (cmd === 'has-owner') {
  process.exit(store.users.owners() > 0 ? 0 : 1);
} else if (cmd === 'render') {
  process.stdout.write(require('./site').render(store.getAll(), { baseUrl: process.env.SITE_URL || 'https://kit.r-agent.kz' }));
} else if (cmd === 'notify-owners') {
  // сообщение владельцу в бот сервера (текст — из stdin). Для служебных проверок по расписанию.
  const text = fs.readFileSync(0, 'utf8').trim().slice(0, 3500);
  const token = store.meta.get('srv_bot_token');
  const chats = store.srv.links().filter(l => l.role === 'owner').map(l => l.chat_id);
  if (!text || !token || !chats.length) { console.error('Нечего или некуда отправлять (нет текста, токена бота сервера или подключённого владельца)'); process.exit(1); }
  Promise.all(chats.map(chat => fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true }), signal: AbortSignal.timeout(20000) }).then(r => r.json())))
    .then(rs => { const ok = rs.filter(r => r.ok).length; console.log('Отправлено владельцу: ' + ok + ' из ' + rs.length); process.exit(ok ? 0 : 1); })
    .catch(e => { console.error('Не отправлено: ' + e.message); process.exit(1); });
} else if (cmd === 'device-ok') {
  const ap = require('./approvals').create(store.db);
  const w = ap.waiting();
  if (!w.length) { console.log('Нет входов, которые ждут подтверждения (запрос живёт 10 минут — начните вход заново).'); process.exit(0); }
  for (const r of w) console.log('Подтверждаю: ' + (r.app === 'crm' ? 'CRM' : 'админка') + ', ' + r.login + ', ' + require('./devices').label(r.ua) + ', ' + r.ip);
  ap.approveAllWaiting('консоль сервера');
  store.log.add('сервер', 'вход подтверждён через консоль (' + w.length + ')');
} else if (cmd === '2fa-off') {
  const u = store.users.byLogin(String(process.argv[3] || ''));
  if (!u) { console.error('Админка: логин не найден'); process.exit(1); }
  const tfa = require('./twofa').create(store.db, '', 'Админка Кит');
  tfa.disable(u.id); store.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  store.log.add('сервер', 'Google Authenticator сброшен через консоль для ' + u.login);
  console.log('Админка: Google Authenticator сброшен для ' + u.login + ' — при следующем входе настройте заново');
} else if (cmd === 'unlock') {
  console.log('Админка: блокировка входа снята (' + require('./loginguard').create(store.db).unlock() + ' записей)');
} else if (cmd === 'backup') {
  console.log(store.backup());
} else if (cmd === 'wa-key') {
  const wa = require('./whatsapp');
  if (process.argv.includes('--if-empty') && wa.keyState().hasKey) { console.log('Ключ Evolution API уже задан — не трогаю'); process.exit(0); }
  const key = fs.readFileSync(0, 'utf8').trim();
  wa.setKey(key, 'сервер').then(k => { console.log('Ключ Evolution API: ' + (k.keyOk ? 'сохранён (зашифрован)' : 'не сохранён')); process.exit(k.keyOk ? 0 : 1); })
    .catch(e => { console.error('Ключ не сохранён: ' + e.message); process.exit(1); });
} else {
  console.log('Команды: init | owner | setup-link | has-owner | render | backup | unlock | device-ok | notify-owners | 2fa-off <логин> | wa-key');
}
