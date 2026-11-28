'use strict';
// Запросы «Это я?» на вход с нового устройства (админка и CRM). Решение — кнопкой владельца в боте сервера
// или командой `sudo kit-device-ok` на сервере. Запрос живёт 10 минут.
const crypto = require('node:crypto');
const TTL = 10 * 60e3;
function create(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS login_requests (rid TEXT PRIMARY KEY, app TEXT NOT NULL, user_id INTEGER NOT NULL, login TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'wait', decided_by TEXT NOT NULL DEFAULT '')`);
  const get = (rid) => db.prepare('SELECT * FROM login_requests WHERE rid = ?').get(String(rid));
  const statusOf = (r) => (!r ? 'expired' : r.status === 'wait' && Date.now() - r.created > TTL ? 'expired' : r.status);
  return {
    make({ app, userId, login, role, ua, ip }) {
      const rid = crypto.randomBytes(12).toString('hex');
      db.prepare('INSERT INTO login_requests (rid, app, user_id, login, role, ua, ip, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(rid, app, Number(userId) || 0, String(login || '').slice(0, 60), String(role || '').slice(0, 40), String(ua || '').slice(0, 300), String(ip || '').slice(0, 64), Date.now());
      return rid;
    },
    status: (rid) => statusOf(get(rid)),
    decide(rid, ok, by) {
      const r = get(rid);
      if (statusOf(r) !== 'wait') return null;
      db.prepare('UPDATE login_requests SET status = ?, decided_by = ? WHERE rid = ?').run(ok ? 'ok' : 'no', String(by || ''), r.rid);
      return r;
    },
    approveAllWaiting(by) {
      return db.prepare("UPDATE login_requests SET status = 'ok', decided_by = ? WHERE status = 'wait' AND created > ?").run(String(by || ''), Date.now() - TTL).changes;
    },
    waiting: () => db.prepare("SELECT app, login, ua, ip, created FROM login_requests WHERE status = 'wait' AND created > ? ORDER BY created").all(Date.now() - TTL),
    cleanup: () => db.prepare('DELETE FROM login_requests WHERE created < ?').run(Date.now() - 30 * 24 * 3600e3),
  };
}
module.exports = { create };
