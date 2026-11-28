'use strict';
// Доверенные устройства: после «Это я» в Telegram браузер получает cookie на год; в базе — только её хэш.
const crypto = require('node:crypto');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const YEAR = 365 * 24 * 3600e3;

function label(ua) {
  ua = String(ua || '');
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'неизвестная система';
  const br = /YaBrowser/.test(ua) ? 'Яндекс Браузер' : /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox|FxiOS/.test(ua) ? 'Firefox'
    : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl|node|python|wget|go-http/i.test(ua) ? 'программа (не браузер)' : 'браузер';
  return br + ' · ' + os;
}
// время по Астане (UTC+5)
function astana(ms = Date.now()) {
  const d = new Date(ms + 5 * 3600e3).toISOString();
  return `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)} ${d.slice(11, 16)}`;
}

function create(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS trusted_devices (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, hash TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL)`);
  return {
    check(uid, token, touch = true) {
      if (!token || !uid) return false;
      const r = db.prepare('SELECT id, last_seen FROM trusted_devices WHERE hash = ? AND user_id = ?').get(sha(token), uid);
      if (!r || Date.now() - r.last_seen > YEAR) return false;
      if (touch) db.prepare('UPDATE trusted_devices SET last_seen = ? WHERE id = ?').run(Date.now(), r.id);
      return true;
    },
    add(uid, ua, ip) {
      const t = crypto.randomBytes(32).toString('base64url');
      db.prepare('INSERT INTO trusted_devices (user_id, hash, label, ip, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)')
        .run(uid, sha(t), label(ua), String(ip || '').slice(0, 64), Date.now(), Date.now());
      return t;
    },
    revokeUser: (uid) => db.prepare('DELETE FROM trusted_devices WHERE user_id = ?').run(uid).changes,
    list: (uid) => db.prepare('SELECT label, ip, created_at, last_seen FROM trusted_devices WHERE user_id = ? ORDER BY last_seen DESC').all(uid),
    cleanup: () => db.prepare('DELETE FROM trusted_devices WHERE last_seen < ?').run(Date.now() - YEAR),
  };
}
module.exports = { create, label, astana };
