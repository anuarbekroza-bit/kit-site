'use strict';
// Защита входа от подбора пароля. Три лимита, хранятся в базе (перезапуск не сбрасывает):
//   • с одного адреса — 5 ошибок за 15 минут;
//   • на один логин — 10 ошибок за час (с любых адресов);
//   • общий — 50 ошибок за час на всю систему → вход на паузе 15 минут.
// Снять все блокировки: кнопка «🔓 Снять блокировку входа» в боте сервера или `sudo kit-unlock` на сервере.
const LIMITS = {
  ip: { max: 5, windowMin: 15 },
  account: { max: 10, windowMin: 60 },
  global: { max: 50, windowMin: 60, pauseMin: 15 },
};

function create(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS login_fails (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, ip TEXT NOT NULL, login TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS login_fails_at ON login_fails(at);
    CREATE INDEX IF NOT EXISTS login_fails_ip ON login_fails(ip, at);
    CREATE INDEX IF NOT EXISTS login_fails_login ON login_fails(login, at);`);
  const norm = (s) => String(s || '').trim().toLowerCase().slice(0, 64);
  const ipOf = (s) => String(s || '').slice(0, 64);
  const mins = (ms) => Math.max(1, Math.ceil(ms / 60e3));

  // trusted: вход с подтверждённого устройства — на него не действуют лимиты «на логин» и общий (чтобы нельзя было нарочно закрыть вход владельцу)
  function blocked(ip, login, opts = {}) {
    const t = Date.now();
    const g = db.prepare('SELECT COUNT(*) AS n, MAX(at) AS last FROM login_fails WHERE at > ?').get(t - LIMITS.global.windowMin * 60e3);
    if (!opts.trusted && g.n >= LIMITS.global.max && t - g.last < LIMITS.global.pauseMin * 60e3) return { scope: 'global', minutes: mins(g.last + LIMITS.global.pauseMin * 60e3 - t) };
    const i = db.prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM login_fails WHERE ip = ? AND at > ?').get(ipOf(ip), t - LIMITS.ip.windowMin * 60e3);
    if (i.n >= LIMITS.ip.max) return { scope: 'ip', minutes: mins(i.first + LIMITS.ip.windowMin * 60e3 - t) };
    const l = norm(login);
    if (l && !opts.trusted) {
      const a = db.prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM login_fails WHERE login = ? AND at > ?').get(l, t - LIMITS.account.windowMin * 60e3);
      if (a.n >= LIMITS.account.max) return { scope: 'account', minutes: mins(a.first + LIMITS.account.windowMin * 60e3 - t) };
    }
    return null;
  }
  const failed = (ip, login) => db.prepare('INSERT INTO login_fails (at, ip, login) VALUES (?, ?, ?)').run(Date.now(), ipOf(ip), norm(login));
  const succeeded = (ip, login) => db.prepare('DELETE FROM login_fails WHERE ip = ? OR login = ?').run(ipOf(ip), norm(login) || '\u0000');
  const unlock = () => db.prepare('DELETE FROM login_fails').run().changes;
  const cleanup = () => db.prepare('DELETE FROM login_fails WHERE at < ?').run(Date.now() - 24 * 3600e3);
  const message = (b) => ({
    ip: `Слишком много неверных попыток с этого устройства. Подождите ${b.minutes} мин.`,
    account: `Этот логин временно заблокирован после неверных попыток. Подождите ${b.minutes} мин.`,
    global: `Вход временно на паузе из-за множества неверных попыток. Подождите ${b.minutes} мин.`,
  })[b.scope];
  return { blocked, failed, succeeded, unlock, cleanup, message, LIMITS };
}

module.exports = { create, LIMITS };
