'use strict';
// Двухфакторный вход: Google Authenticator (TOTP, RFC 6238) + 10 одноразовых резервных кодов.
// Секрет хранится в базе зашифрованным (AES-256-GCM, ключ из секрета приложения), резервные коды — только в виде HMAC.
// QR-код рисует библиотека qrcode (MIT), лежит в vendor/.
// Отключить на сервере: sudo kit-2fa-off <логин>  (при следующем входе пользователь настроит заново).
const crypto = require('node:crypto');
const path = require('node:path');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(s) {
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const ch of clean) { val = (val << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function hotp(key, counter, digits = 6) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, '0');
}
const stepNow = () => Math.floor(Date.now() / 1000 / 30);

function qrSvg(text) {
  const QR = require(path.join(__dirname, 'vendor/node_modules/qrcode/lib/core/qrcode'));
  const m = QR.create(text, { errorCorrectionLevel: 'M' }).modules;
  const q = 4, n = m.size + q * 2; let d = '';
  for (let r = 0; r < m.size; r++) for (let c = 0; c < m.size; c++) if (m.get(r, c)) d += `M${c + q} ${r + q}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="220" height="220" shape-rendering="crispEdges" role="img" aria-label="QR-код для Google Authenticator"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

const CODE_ABC = 'abcdefghjkmnpqrstuvwxyz23456789';
const normCode = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function create(db, secretKey, issuer) {
  db.exec(`CREATE TABLE IF NOT EXISTS twofa (user_id INTEGER PRIMARY KEY, secret_enc TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
      last_step INTEGER NOT NULL DEFAULT 0, backup TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS auth_pending (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, kind TEXT NOT NULL,
      tries INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL, ip TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '', data TEXT NOT NULL DEFAULT '');`);
  const master = () => {
    const s = String(secretKey || '').trim();
    if (s.length < 16) throw Object.assign(new Error('На сервере не задан секрет приложения — двухфакторный вход невозможен'), { code: 500 });
    return crypto.createHash('sha256').update('kit-2fa:' + s).digest();
  };
  const enc = (plain) => {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', master(), iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
  };
  const dec = (blob) => {
    const [v, iv, tag, ct] = String(blob).split(':');
    if (v !== 'v1') throw new Error('bad 2fa blob');
    const d = crypto.createDecipheriv('aes-256-gcm', master(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
  };
  const codeHash = (c) => crypto.createHmac('sha256', master()).update('backup:' + normCode(c)).digest('hex');
  const row = (uid) => db.prepare('SELECT * FROM twofa WHERE user_id = ?').get(uid);
  const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

  function checkTotp(r, code) {
    const c = String(code || '').replace(/\D/g, '');
    if (c.length !== 6) return null;
    const key = b32decode(dec(r.secret_enc)), now = stepNow();
    for (const s of [now, now - 1, now + 1]) {
      if (s <= r.last_step) continue; // один и тот же код дважды не принимается
      const a = Buffer.from(hotp(key, s)), b = Buffer.from(c);
      if (crypto.timingSafeEqual(a, b)) return s;
    }
    return null;
  }
  function makeBackup(uid) {
    const codes = [], hashes = [];
    for (let i = 0; i < 10; i++) {
      let c = ''; const rnd = crypto.randomBytes(8);
      for (const b of rnd) c += CODE_ABC[b % CODE_ABC.length];
      codes.push(c.slice(0, 4) + '-' + c.slice(4)); hashes.push(codeHash(c));
    }
    db.prepare('UPDATE twofa SET backup = ?, updated_at = ? WHERE user_id = ?').run(JSON.stringify(hashes), Date.now(), uid);
    return codes;
  }

  return {
    isEnabled: (uid) => { const r = row(uid); return !!(r && r.enabled); },
    status: (uid) => { const r = row(uid); return { enabled: !!(r && r.enabled), backupLeft: r && r.enabled ? JSON.parse(r.backup).length : 0 }; },
    // начало настройки: секрет (новый или уже выданный, пока не подтверждён), ссылка otpauth и QR
    startEnroll(uid, account) {
      let r = row(uid);
      if (r && r.enabled) throw Object.assign(new Error('Google Authenticator уже включён'), { code: 400 });
      if (!r) {
        db.prepare('INSERT INTO twofa (user_id, secret_enc, enabled, updated_at) VALUES (?, ?, 0, ?)').run(uid, enc(b32encode(crypto.randomBytes(20))), Date.now());
        r = row(uid);
      }
      const secret = dec(r.secret_enc);
      const label = encodeURIComponent(issuer) + ':' + encodeURIComponent(account);
      const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
      return { secret: secret.replace(/(.{4})/g, '$1 ').trim(), uri, svg: qrSvg(uri) };
    },
    // подтверждение первым кодом → включено, выдаём 10 резервных кодов (показываются один раз)
    confirmEnroll(uid, code) {
      const r = row(uid);
      if (!r || r.enabled) return null;
      const s = checkTotp(r, code);
      if (s === null) return null;
      db.prepare('UPDATE twofa SET enabled = 1, last_step = ?, updated_at = ? WHERE user_id = ?').run(s, Date.now(), uid);
      return makeBackup(uid);
    },
    // проверка при входе: 6 цифр из приложения или резервный код
    verify(uid, code) {
      const r = row(uid);
      if (!r || !r.enabled) return null;
      const s = checkTotp(r, code);
      if (s !== null) { db.prepare('UPDATE twofa SET last_step = ? WHERE user_id = ?').run(s, uid); return { how: 'app' }; }
      const n = normCode(code);
      if (n.length !== 8) return null;
      const list = JSON.parse(r.backup), h = codeHash(n), i = list.indexOf(h);
      if (i < 0) return null;
      list.splice(i, 1);
      db.prepare('UPDATE twofa SET backup = ? WHERE user_id = ?').run(JSON.stringify(list), uid);
      return { how: 'backup', left: list.length };
    },
    newBackupCodes(uid, code) {
      const r = row(uid);
      if (!r || !r.enabled) return null;
      const s = checkTotp(r, code);
      if (s === null) return null;
      db.prepare('UPDATE twofa SET last_step = ? WHERE user_id = ?').run(s, uid);
      return makeBackup(uid);
    },
    disable: (uid) => db.prepare('DELETE FROM twofa WHERE user_id = ?').run(uid).changes > 0,
    // промежуточный шаг входа (пароль верный, ждём код): токен в cookie, в базе — только его хэш
    pending: {
      create(uid, kind, ip, ua, ttlMin = 10, data = '') {
        const token = crypto.randomBytes(32).toString('base64url');
        db.prepare('DELETE FROM auth_pending WHERE expires < ? OR (user_id = ? AND kind = ?)').run(Date.now(), uid, kind);
        db.prepare('INSERT INTO auth_pending (token_hash, user_id, kind, expires, ip, ua, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(sha(token), uid, kind, Date.now() + ttlMin * 60e3, String(ip || '').slice(0, 64), String(ua || '').slice(0, 300), String(data || ''));
        return token;
      },
      get(token) {
        if (!token) return null;
        const r = db.prepare('SELECT * FROM auth_pending WHERE token_hash = ?').get(sha(token));
        return r && r.expires > Date.now() ? r : null;
      },
      // неверный код: +1 попытка; после 5 — шаг сгорает, нужно заново вводить пароль
      miss(token) {
        db.prepare('UPDATE auth_pending SET tries = tries + 1 WHERE token_hash = ?').run(sha(token));
        const r = db.prepare('SELECT tries FROM auth_pending WHERE token_hash = ?').get(sha(token));
        if (r && r.tries >= 5) { db.prepare('DELETE FROM auth_pending WHERE token_hash = ?').run(sha(token)); return true; }
        return false;
      },
      remove: (token) => db.prepare('DELETE FROM auth_pending WHERE token_hash = ?').run(sha(token || '')),
      cleanup: () => db.prepare('DELETE FROM auth_pending WHERE expires < ?').run(Date.now()),
    },
  };
}

module.exports = { create, _test: { b32encode, b32decode, hotp, qrSvg } };
