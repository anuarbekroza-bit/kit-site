'use strict';
/* CRM «Кит» — интерфейс. Без сторонних библиотек. */

// ---------- общие помощники ----------
const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const money = (n) => num(n) + ' ₸';
const PAY = { kaspi: 'Kaspi QR', card: 'Карта', cash: 'Наличные' };
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const dayLabel = (iso) => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
function todayIso() {
  const d = new Date(Date.now() + 5 * 3600e3); // время Астаны
  return d.toISOString().slice(0, 10);
}
function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

async function api(method, url, body) {
  const res = await fetch('/api' + url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-CRM': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin'
  });
  let data = {};
  try { data = await res.json(); } catch { /* пусто */ }
  if (res.status === 401 && url !== '/me' && !url.startsWith('/login') && !url.startsWith('/invite') && !url.startsWith('/2fa') && !url.startsWith('/device')) {
    state.me = null;
    go('login');
    throw new Error(data.error || 'Войдите в систему');
  }
  if (!res.ok) throw Object.assign(new Error(data.error || 'Ошибка'), { status: res.status, data });
  return data;
}

let toastTimer = null;
function toast(text, isErr) {
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div');
  el.className = 'toast' + (isErr ? ' err' : '');
  el.setAttribute('role', 'status');
  el.textContent = text;
  document.body.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), isErr ? 5000 : 3000);
}
const oops = (e) => toast(e.message || String(e), true);

// ---------- состояние и маршруты ----------
const state = {
  me: null,
  cart: [], payment: 'kaspi', discount: 0, showDiscount: false,
  products: [], categories: [], q: '', cat: 0, lowOnly: false,
  period: 'day', salesDay: null,
  receipt: { supplier: '', doc_number: '', doc_date: '', lines: [] }
};

const NAV = [
  ['kassa', 'Касса', 'sell'],
  ['sklad', 'Товары и склад', null],
  ['prihod', 'Приход товара', 'receive'],
  ['prodazhi', 'Продажи', null],
  ['otchety', 'Отчёты', null],
  ['klienty', 'Клиенты', null, true],
  ['chats', 'Чаты', 'chats'],
  ['chaty', 'Сделки', 'chats'],
  ['1c', 'Обмен с 1С', 'reportsAll', true],
  ['whatsapp', 'WhatsApp', 'whatsapp'],
  ['brain', 'Мозг ИИ', 'aiBrain'],
  ['sotrudniki', 'Сотрудники и доступ', 'staff'],
  ['sistema', 'Система', 'system'],
  ['bezopasnost', 'Вход и безопасность', null]
];
const allowed = (perm) => !perm || (state.me && state.me.can[perm]);
const defaultRoute = () => (state.me.can.sell ? (state.me.can.reportsAll ? 'otchety' : 'kassa') : state.me.can.system ? 'sistema' : 'sklad');

function go(route) { if (location.hash !== '#/' + route) location.hash = '#/' + route; else render(); }
window.addEventListener('hashchange', render);

// делегирование событий: data-act на кнопках, data-in на полях
let acts = {};
let inputs = {};
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = acts[el.dataset.act];
  if (fn) { e.preventDefault(); fn(el, e); }
});
document.addEventListener('input', (e) => {
  const fn = inputs[e.target.dataset?.in];
  if (fn) fn(e.target, e);
});
document.addEventListener('change', (e) => {
  const fn = inputs[e.target.dataset?.ch];
  if (fn) fn(e.target, e);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal();
  if (e.key === 'Enter' && e.target.dataset?.enter) {
    const fn = acts[e.target.dataset.enter];
    if (fn) { e.preventDefault(); fn(e.target, e); }
  }
});

// ---------- окна ----------
function openModal(html) {
  closeModal();
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
  bg.addEventListener('click', (e) => { if (e.target === bg) closeModal(); });
  document.body.appendChild(bg);
  bg.querySelector('input, select, button')?.focus();
  return bg;
}
function closeModal() { document.querySelector('.modal-bg')?.remove(); }
const val = (sel) => document.querySelector(sel)?.value ?? '';

// ---------- каркас ----------
const LOGO = '<div class="brand-mark"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 14c2-5 7-7 12-5 3 1 5 4 6 7-3 1-6 1-9 0-3-1-6-1-9-2z"/><path d="M8 7c0-2 1-3 2-4"/></svg></div>';

function shell(route, { title, sub = '', tools = '', body }) {
  const links = NAV.filter(([, , perm]) => allowed(perm)).map(([r, label, , soon]) =>
    `<a href="#/${r}" class="${r === route ? 'on' : ''}" ${r === route ? 'aria-current="page"' : ''}><span>${label}</span>${soon ? '<span class="soon">скоро</span>' : ''}</a>`).join('');
  const demo = state.me.demo ? '<span class="pill warn">Демо-данные</span>' : '';
  $app.innerHTML = `<div class="layout">
    <nav class="nav" aria-label="Главное меню">
      <div class="brand">${LOGO}<span class="brand-name">Кит</span></div>
      ${links}
      <div class="nav-user"><b>${esc(state.me.name)}</b><span>Роль: ${esc(state.me.role_name)}</span>
        <button type="button" data-act="logout">Выйти</button></div>
    </nav>
    <main class="main">
      <header class="top"><div><h1>${title}</h1>${sub ? `<div class="sub">${sub}</div>` : ''}</div>
        <div class="tools">${demo}${tools}</div></header>
      <div class="content">${body}</div>
    </main></div>`;
  document.title = `${title.replace(/<[^>]+>/g, '')} · Кит`;
}

const commonActs = () => ({
  logout: async () => {
    try { await api('POST', '/logout', {}); } catch { /* всё равно выходим */ }
    state.me = null; state.cart = [];
    go('login');
  }
});

let lastRoute = '';
async function render() {
  closeModal();
  waStop();
  chatStop();
  messStop();
  if (location.hash !== lastRoute) { lastRoute = location.hash; window.scrollTo(0, 0); }
  acts = commonActs();
  inputs = {};
  const [route, ...rest] = location.hash.replace(/^#\/?/, '').split('/');
  try {
    if (route === 'invite') return await pageInvite(rest.join('/'));
    if (!state.me) {
      try { state.me = await api('GET', '/me'); } catch { state.me = null; }
    }
    if (!state.me) return pageLogin();
    if (!route || route === 'login') return go(defaultRoute());
    const item = NAV.find(([r]) => r === route);
    if (!item || !allowed(item[2])) return go(defaultRoute());
    const pages = { kassa: pageKassa, sklad: pageSklad, prihod: pagePrihod, prodazhi: pageProdazhi, otchety: pageOtchety,
      klienty: pageSoon, chats: pageChats, chaty: pageChaty, '1c': pageSoon, whatsapp: pageWhatsapp, brain: pageBrain, sotrudniki: pageStaff, sistema: pageSystem, bezopasnost: pageSecurity };
    await pages[route](route, rest);
  } catch (e) {
    if (state.me) oops(e);
  }
}

// ---------- вход ----------
function pageLogin() {
  document.title = 'Вход · Кит';
  let pin = '';
  let mode = 'pass'; // вход по PIN выключен
  const draw = () => {
    $app.innerHTML = `<div class="login"><div class="card">
      <div class="brand" style="padding:0">${LOGO}<span class="brand-name">Кит · CRM</span></div>
      ${mode === 'pin' ? `
        <div class="pin-dots" aria-label="Введено цифр: ${pin.length}">${[0, 1, 2, 3, 4, 5].map((i) => `<i class="${i < pin.length ? 'on' : ''}"></i>`).join('')}</div>
        <div class="keypad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => `<button type="button" data-act="d" data-d="${d}">${d}</button>`).join('')}
          <button type="button" data-act="del" aria-label="Стереть">⌫</button><button type="button" data-act="d" data-d="0">0</button>
          <button type="button" data-act="pinGo" style="background:#1D6FD8;color:#fff;border-color:#1D6FD8;font-size:16px">Войти</button></div>`
      : `
        <div class="field"><label for="l-login">Логин</label><input id="l-login" class="input" autocomplete="username" data-enter="passGo"></div>
        <div class="field"><label for="l-pass">Пароль</label><input id="l-pass" type="password" class="input" autocomplete="current-password" data-enter="passGo"></div>
        <button type="button" class="btn primary" data-act="passGo">Войти</button>`}
    </div></div>`;
    if (mode === 'pass') document.getElementById('l-login').focus();
  };
  const done = async () => { state.me = await api('GET', '/me'); go(defaultRoute()); };
  acts = {
    mode: (el) => { mode = el.dataset.m; pin = ''; draw(); },
    d: (el) => { if (pin.length < 6) { pin += el.dataset.d; draw(); } },
    del: () => { pin = pin.slice(0, -1); draw(); },
    pinGo: async () => {
      if (pin.length < 4) return toast('PIN — от 4 до 6 цифр', true);
      try { await api('POST', '/login', { pin }); await done(); } catch (e) { pin = ''; draw(); oops(e); }
    },
    passGo: async () => {
      try { const r = await api('POST', '/login', { login: val('#l-login'), password: val('#l-pass') }); if (r.step) return pageSecond(); await done(); } catch (e) { oops(e); }
    }
  };
  window.onkeydown = (e) => {
    if (mode !== 'pin' || state.me) return;
    if (/^\d$/.test(e.key)) acts.d({ dataset: { d: e.key } });
    else if (e.key === 'Backspace') acts.del();
    else if (e.key === 'Enter') acts.pinGo();
  };
  draw();
}

// ---------- второй шаг входа: Google Authenticator ----------
async function pageSecond() {
  document.title = 'Код · Кит';
  let st;
  try { st = await api('GET', '/2fa/state'); } catch (e) { toast(e.message, true); return pageLogin(); }
  const card = (inner) => { $app.innerHTML = `<div class="login"><div class="card"><div class="brand" style="padding:0">${LOGO}<span class="brand-name">Кит · CRM</span></div>${inner}</div></div>`; document.getElementById('c-code')?.focus(); };
  const finish = async () => { state.me = await api('GET', '/me'); history.replaceState(null, '', '#/' + defaultRoute()); render(); };
  let waitTimer = null;
  const waitDevice = (sent) => {
    card(`<h1 style="font-size:20px">Подтвердите вход в Telegram</h1>
      <p style="margin:0;color:#5B6470">Это устройство входит впервые. Владельцу в бот <b>@serverroza_bot</b> пришло сообщение — нажмите там <b>«✅ Это я»</b>. Страница откроется сама. Ждём до 10 минут.</p>
      ${sent === 0 ? '<p style="margin:0;color:#B3261E">Сообщение в Telegram не отправилось. Владелец может подтвердить вход на сервере командой <b>sudo kit-device-ok</b>.</p>' : ''}
      <p id="w-st" style="margin:0">⏳ Ждём подтверждения…</p><a href="#/login" data-act="back">← Отменить</a>`);
    acts = { back: () => { clearTimeout(waitTimer); pageLogin(); } };
    const tick = async () => {
      if (state.me || location.hash.startsWith('#/invite')) return;
      try {
        const r = await api('GET', '/device/status');
        const el = document.getElementById('w-st');
        if (r.ok) { if (el) el.textContent = '✅ Подтверждено, входим…'; return finish(); }
        if (r.denied) { if (el) el.textContent = '⛔ Вход отклонён владельцем.'; return; }
        if (r.expired) { toast('Время на подтверждение вышло. Войдите заново.', true); return pageLogin(); }
      } catch { /* сеть — попробуем ещё раз */ }
      waitTimer = setTimeout(tick, 3000);
    };
    waitTimer = setTimeout(tick, 2000);
  };
  const showCodes = (codes, wait) => {
    card(`<h1 style="font-size:20px">Google Authenticator включён ✓</h1>
      <p style="margin:0"><b>Сохраните эти 10 резервных кодов</b> — перепишите на бумагу или сохраните в надёжном месте. Каждый срабатывает один раз вместо 6 цифр, если телефона нет под рукой. Больше они показаны не будут.</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px 18px;font-family:ui-monospace,Menlo,monospace;font-size:17px;background:#F3F5F8;padding:12px 16px;border-radius:10px">${codes.map((c) => `<span>${esc(c)}</span>`).join('')}</div>
      <button type="button" class="btn primary" data-act="go">Я сохранил(а) коды — продолжить</button>`);
    acts = { go: () => (wait ? waitDevice(wait.sent) : finish()) };
  };
  const submit = async () => {
    try {
      const r = await api('POST', '/2fa', { code: val('#c-code') });
      if (r.codes) return showCodes(r.codes, r.device === 'wait' ? { sent: r.sent } : null);
      if (r.backupLeft !== undefined) toast(`Вход по резервному коду. Осталось кодов: ${r.backupLeft}`);
      if (r.device === 'wait') return waitDevice(r.sent);
      await finish();
    } catch (e) {
      if (e.status === 401) { toast(e.message, true); return pageLogin(); }
      oops(e); const el = document.getElementById('c-code'); if (el) { el.value = ''; el.focus(); }
    }
  };
  const input = (max) => `<div class="field"><label for="c-code">${max === 6 ? '6 цифр из приложения' : 'Код из Google Authenticator или резервный код'}</label>
    <input id="c-code" class="input" inputmode="numeric" autocomplete="one-time-code" maxlength="${max}" style="font-size:24px;letter-spacing:.3em;text-align:center" data-enter="submit"></div>`;
  if (st.step === 'enroll') {
    card(`<h1 style="font-size:20px">Включите вход с кодом</h1>
      <p style="margin:0;color:#5B6470">Теперь после пароля нужен ещё код из телефона. Это защищает CRM, даже если пароль узнают.</p>
      <ol style="margin:0;padding-left:20px;color:#5B6470;line-height:1.5"><li>Установите на телефон <b>Google Authenticator</b>.</li>
        <li>Нажмите <b>«+»</b> → <b>«Сканировать QR-код»</b> и наведите камеру на код ниже.</li><li>Введите 6 цифр из приложения.</li></ol>
      <div style="display:flex;justify-content:center">${st.svg}</div>
      <details style="color:#5B6470"><summary>Не получается отсканировать? Ввести ключ вручную</summary>
        <p style="margin:6px 0">«+» → «Ввести ключ настройки». Аккаунт: <b>${esc(st.account)}</b>, ключ:</p>
        <div style="font-family:ui-monospace,Menlo,monospace;word-break:break-all;background:#F3F5F8;padding:8px 10px;border-radius:8px">${esc(st.secret)}</div></details>
      ${input(6)}<button type="button" class="btn primary" data-act="submit">Подтвердить</button>`);
  } else {
    card(`<h1 style="font-size:20px">Код из Google Authenticator</h1>
      <p style="margin:0;color:#5B6470">Откройте Google Authenticator и введите 6 цифр для «CRM Кит». Нет телефона — введите резервный код.</p>
      ${input(9)}<button type="button" class="btn primary" data-act="submit">Войти</button>
      <a href="#/login" data-act="back">← Ввести логин заново</a>`);
  }
  acts = { submit, back: () => pageLogin() };
}

// ---------- вход и безопасность (каждый сотрудник) ----------
async function pageSecurity(route) {
  const s = await api('GET', '/me/2fa');
  shell(route, {
    title: 'Вход и безопасность',
    body: `<section class="card" style="max-width:520px"><h2>Google Authenticator</h2>
      <p>${s.enabled ? '<span class="pill ok">Включён ✓</span>' : 'Не включён'}</p>
      ${s.enabled ? `<p class="mut">Резервных кодов осталось: <b>${s.backupLeft}</b> из 10. Новые коды заменят старые.</p>
        <div class="field"><label for="s-code">Код из Google Authenticator</label><input id="s-code" class="input" inputmode="numeric" maxlength="6" autocomplete="one-time-code" data-enter="newCodes"></div>
        <button type="button" class="btn" data-act="newCodes">Новые резервные коды</button><div id="s-codes"></div>` : ''}
    </section>`
  });
  acts.newCodes = async () => {
    try {
      const r = await api('POST', '/me/2fa/backup', { code: val('#s-code') });
      document.getElementById('s-codes').innerHTML = `<p style="margin-top:14px"><b>Сохраните коды</b> — больше они показаны не будут:</p>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px 18px;font-family:ui-monospace,Menlo,monospace;font-size:16px;background:#F3F5F8;padding:12px 16px;border-radius:10px">${r.codes.map((c) => `<span>${esc(c)}</span>`).join('')}</div>`;
      document.getElementById('s-code').value = '';
    } catch (e) { oops(e); }
  };
}

async function pageInvite(token) {
  document.title = 'Пароль · Кит';
  let info;
  try { info = await api('GET', '/invite/' + encodeURIComponent(token)); } catch (e) {
    $app.innerHTML = `<div class="login"><div class="card"><h1 style="font-size:20px">Ссылка не работает</h1><p>${esc(e.message)}</p><a href="#/login">Ко входу</a></div></div>`;
    return;
  }
  $app.innerHTML = `<div class="login"><div class="card">
    <div class="brand" style="padding:0">${LOGO}<span class="brand-name">Кит · CRM</span></div>
    <h1 style="font-size:20px">Здравствуйте, ${esc(info.name)}!</h1>
    <p style="margin:0;color:#5B6470">Роль: ${esc(info.role)}. Придумайте пароль для входа.</p>
    ${info.login ? `<p style="margin:0">Ваш логин: <b>${esc(info.login)}</b></p>` : `
      <div class="field"><label for="i-login">Логин (латиницей, например aigerim)</label><input id="i-login" class="input" autocomplete="username"></div>`}
    <div class="field"><label for="i-pass">Пароль, не короче 10 символов</label><input id="i-pass" type="password" class="input" autocomplete="new-password"></div>
    <div class="field"><label for="i-pass2">Пароль ещё раз</label><input id="i-pass2" type="password" class="input" autocomplete="new-password" data-enter="save"></div>
    <button type="button" class="btn primary" data-act="save">Сохранить и войти</button>
  </div></div>`;
  acts = {
    save: async () => {
      if (val('#i-pass') !== val('#i-pass2')) return toast('Пароли не совпадают', true);
      try {
        await api('POST', '/invite/' + encodeURIComponent(token), { login: val('#i-login'), password: val('#i-pass') });
        history.replaceState(null, '', '#/login');
        return pageSecond();
      } catch (e) { oops(e); }
    }
  };
}

// ---------- касса ----------
async function loadCatalog() {
  [state.products, state.categories] = await Promise.all([api('GET', '/products'), api('GET', '/categories')]);
}

async function pageKassa(route) {
  await loadCatalog();
  const draw = () => {
    const q = state.q.trim().toLowerCase();
    const list = state.products.filter((p) => (!state.cat || p.category_id === state.cat) &&
      (!q || p.name.toLowerCase().includes(q) || (p.sku || '').toLowerCase().includes(q) || p.variants.some((v) => v.barcode === state.q.trim())));
    const subtotal = state.cart.reduce((a, l) => a + l.price * l.qty, 0);
    const total = Math.max(0, subtotal - state.discount);
    const goods = list.length ? list.map((p) => `
      <div class="good">
        <div class="ph">фото товара</div>
        <div class="b">
          <span class="nm">${esc(p.name)}</span>
          <span class="mut">${esc([p.color, p.sku].filter(Boolean).join(' · '))}</span>
          <span class="pr">${money(p.price)}</span>
          <div class="sizes">${p.variants.map((v) => {
            const inCart = state.cart.find((l) => l.variant_id === v.id)?.qty || 0;
            const left = v.stock - inCart;
            return `<button type="button" class="size ${left > 0 && left <= 1 ? 'few' : ''}" data-act="add" data-v="${v.id}" ${left <= 0 ? 'disabled' : ''}
              aria-label="${esc(p.name)}, размер ${esc(v.size)}, осталось ${left}"><b>${esc(v.size)}</b><span>${left} шт</span></button>`;
          }).join('')}</div>
        </div>
      </div>`).join('') : '<p class="empty">Ничего не нашлось</p>';
    const lines = state.cart.length ? state.cart.map((l, i) => `
      <div class="line">
        <div class="t"><b>${esc(l.name)}</b><span>${esc(l.size)}${l.color ? ' · ' + esc(l.color) : ''}</span>
          <div class="qty"><button type="button" data-act="minus" data-i="${i}" aria-label="Меньше">−</button><span>${l.qty} шт</span><button type="button" data-act="plus" data-i="${i}" aria-label="Больше">+</button></div></div>
        <b>${money(l.price * l.qty)}</b>
      </div>`).join('') : '<p class="empty">Нажмите на размер товара, чтобы добавить его в чек</p>';

    shell(route, {
      title: 'Касса',
      sub: `${esc(state.me.name)} · ${new Date().toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}`,
      body: `<div class="row">
        <section class="grow" aria-label="Товары" style="display:flex;flex-direction:column;gap:16px">
          <div class="toolbar">
            <label for="k-q" class="sr">Поиск</label>
            <input id="k-q" type="search" class="input" placeholder="Поиск: название, артикул, штрихкод" value="${esc(state.q)}" data-in="q" data-enter="scan" autocomplete="off">
          </div>
          <div class="chips">
            <button type="button" class="chip ${!state.cat ? 'on' : ''}" data-act="cat" data-c="0">Все</button>
            ${state.categories.map((c) => `<button type="button" class="chip ${state.cat === c.id ? 'on' : ''}" data-act="cat" data-c="${c.id}">${esc(c.name)}</button>`).join('')}
          </div>
          <div class="goods">${goods}</div>
        </section>
        <aside class="side card check" aria-label="Чек">
          <div class="sumrow"><h2>Чек</h2>${state.cart.length ? '<button type="button" class="btn link" data-act="clear">Очистить</button>' : ''}</div>
          ${lines}
          ${state.cart.length ? `
            <div class="sumrow" style="font-size:14px;color:#5B6470"><span>Сумма</span><span>${money(subtotal)}</span></div>
            ${state.showDiscount || state.discount ? `<div class="field"><label for="k-disc">Скидка, ₸${state.me.can.bigDiscount ? '' : ' (до 10%)'}</label>
              <input id="k-disc" class="input" inputmode="numeric" value="${state.discount || ''}" data-in="disc"></div>`
              : '<button type="button" class="btn link" style="align-self:flex-start" data-act="showDisc">+ Скидка</button>'}
            <div class="sumrow"><span style="font-size:16px;font-weight:600">Итого</span><span class="total" id="k-total">${money(total)}</span></div>
            <fieldset style="border:none;margin:0;padding:0"><legend class="mut" style="padding:0 0 8px">Способ оплаты</legend>
              <div class="pay">${Object.entries(PAY).map(([k, v]) => `<button type="button" class="${state.payment === k ? 'on' : ''}" aria-pressed="${state.payment === k}" data-act="pay" data-p="${k}">${v}</button>`).join('')}</div>
            </fieldset>
            ${state.payment !== 'cash' ? `<p class="note">Введите ${money(total)} на терминале Kaspi. Автоматическая передача суммы появится позже.</p>` : ''}
            <button type="button" class="btn go" data-act="sell">Оплачено — провести продажу</button>` : ''}
        </aside>
      </div>`
    });
  };
  const keepFocus = (fn) => (el, e) => {
    const pos = el.selectionStart;
    fn(el, e);
    const again = document.getElementById(el.id);
    if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { /* поле без курсора */ } }
  };
  const addVariant = (vid) => {
    for (const p of state.products) {
      const v = p.variants.find((x) => x.id === vid);
      if (!v) continue;
      const line = state.cart.find((l) => l.variant_id === vid);
      if ((line?.qty || 0) >= v.stock) return toast('Больше нет на складе', true);
      if (line) line.qty += 1;
      else state.cart.push({ variant_id: v.id, name: p.name, color: p.color, size: v.size, price: p.price, qty: 1 });
      return draw();
    }
  };
  Object.assign(acts, {
    add: (el) => addVariant(Number(el.dataset.v)),
    plus: (el) => addVariant(state.cart[Number(el.dataset.i)].variant_id),
    minus: (el) => { const l = state.cart[Number(el.dataset.i)]; l.qty -= 1; if (l.qty <= 0) state.cart.splice(Number(el.dataset.i), 1); if (!state.cart.length) state.discount = 0; draw(); },
    clear: () => { state.cart = []; state.discount = 0; state.showDiscount = false; draw(); },
    cat: (el) => { state.cat = Number(el.dataset.c); draw(); },
    pay: (el) => { state.payment = el.dataset.p; draw(); },
    showDisc: () => { state.showDiscount = true; draw(); document.getElementById('k-disc')?.focus(); },
    scan: () => {
      const code = state.q.trim();
      for (const p of state.products) {
        const v = p.variants.find((x) => x.barcode && x.barcode === code);
        if (v) { state.q = ''; addVariant(v.id); return; }
      }
    },
    sell: async (el) => {
      el.disabled = true;
      try {
        const r = await api('POST', '/sales', { items: state.cart.map((l) => ({ variant_id: l.variant_id, qty: l.qty })), payment: state.payment, discount: state.discount });
        state.cart = []; state.discount = 0; state.showDiscount = false;
        toast(`Чек № ${r.id} проведён: ${money(r.total)}`);
        state.products = await api('GET', '/products');
        draw();
      } catch (e) { el.disabled = false; oops(e); }
    }
  });
  inputs = {
    q: keepFocus((el) => { state.q = el.value; draw(); }),
    disc: keepFocus((el) => { state.discount = Math.max(0, Number(el.value.replace(/\D/g, '')) || 0); draw(); })
  };
  draw();
}

// ---------- товары и склад ----------
async function pageSklad(route) {
  await loadCatalog();
  if (state.me.can.editProducts) state.products = await api('GET', '/products?all=1');
  const canEdit = state.me.can.editProducts;
  const showCost = state.me.can.viewCost;
  const draw = () => {
    const q = state.q.trim().toLowerCase();
    const list = state.products.filter((p) => (!state.cat || p.category_id === state.cat) &&
      (!q || p.name.toLowerCase().includes(q) || (p.sku || '').toLowerCase().includes(q)) &&
      (!state.lowOnly || p.variants.some((v) => v.stock <= p.low_stock)));
    const units = state.products.filter((p) => p.active).reduce((a, p) => a + p.stock, 0);
    const rows = list.map((p) => `<tr${p.active ? '' : ' style="opacity:.55"'}>
      <td><div class="b">${esc(p.name)}${p.active ? '' : ' <span class="tag">скрыт</span>'}</div><div class="mut">${esc([p.sku, p.color].filter(Boolean).join(' · '))}</div></td>
      <td>${esc(p.category || '—')}</td>
      <td><div class="sizes">${p.variants.map((v) => {
        const cls = v.stock === 0 ? 'zero' : v.stock <= p.low_stock ? 'few' : '';
        return canEdit ? `<button type="button" class="tag ${cls}" style="border:none;cursor:pointer" data-act="stock" data-v="${v.id}" data-p="${p.id}" title="Изменить остаток">${esc(v.size)}: ${v.stock}</button>`
          : `<span class="tag ${cls}">${esc(v.size)}: ${v.stock}</span>`;
      }).join('')}</div></td>
      <td class="r b">${p.stock} шт</td>
      ${showCost ? `<td class="r mut" style="font-size:14px">${money(p.cost)}</td>` : ''}
      <td class="r b">${money(p.price)}</td>
      ${canEdit ? `<td class="r"><button type="button" class="btn small" data-act="edit" data-p="${p.id}">Изменить</button></td>` : ''}
    </tr>`).join('');
    shell(route, {
      title: 'Товары и склад',
      sub: `${state.products.filter((p) => p.active).length} ${plural(state.products.length, 'модель', 'модели', 'моделей')} · ${num(units)} шт на складе`,
      tools: canEdit ? '<button type="button" class="btn primary" data-act="new">+ Добавить товар</button>' : '',
      body: `<div class="toolbar">
          <label for="s-q" class="sr">Поиск</label>
          <input id="s-q" type="search" class="input" placeholder="Поиск: название или артикул" value="${esc(state.q)}" data-in="q" autocomplete="off">
          <label for="s-cat" class="sr">Категория</label>
          <select id="s-cat" class="input" style="width:auto" data-ch="cat"><option value="0">Все категории</option>
            ${state.categories.map((c) => `<option value="${c.id}" ${state.cat === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
          <label class="btn" style="display:flex;gap:8px;align-items:center"><input type="checkbox" data-ch="low" ${state.lowOnly ? 'checked' : ''}> Только заканчивающиеся</label>
        </div>
        <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Товар</th><th>Категория</th><th>Остаток по размерам</th><th class="r">Всего</th>
          ${showCost ? '<th class="r">Закупка</th>' : ''}<th class="r">Продажа</th>${canEdit ? '<th><span class="sr">Действия</span></th>' : ''}</tr></thead>
          <tbody>${rows || `<tr><td colspan="7" class="empty">Товаров нет</td></tr>`}</tbody></table></div>
        ${showCost ? '<p class="mut" style="font-size:13px;margin:0">Закупочную цену видят только руководитель и владелец.</p>' : ''}`
    });
  };
  const productForm = (p) => openModal(`
    <h2>${p ? 'Изменить товар' : 'Новый товар'}</h2>
    <div class="field"><label for="p-name">Название</label><input id="p-name" class="input" value="${esc(p?.name)}"></div>
    <div class="grid3">
      <div class="field"><label for="p-sku">Артикул</label><input id="p-sku" class="input" value="${esc(p?.sku)}"></div>
      <div class="field"><label for="p-color">Цвет</label><input id="p-color" class="input" value="${esc(p?.color)}"></div>
    </div>
    <div class="field"><label for="p-cat">Категория</label><input id="p-cat" class="input" list="p-cats" value="${esc(p?.category)}">
      <datalist id="p-cats">${state.categories.map((c) => `<option value="${esc(c.name)}">`).join('')}</datalist></div>
    <div class="grid3">
      <div class="field"><label for="p-price">Цена продажи, ₸</label><input id="p-price" class="input" inputmode="numeric" value="${p?.price ?? ''}"></div>
      <div class="field"><label for="p-cost">Закупочная цена, ₸</label><input id="p-cost" class="input" inputmode="numeric" value="${p?.cost ?? ''}"></div>
      <div class="field"><label for="p-low">«Заканчивается», если осталось ≤</label><input id="p-low" class="input" inputmode="numeric" value="${p?.low_stock ?? 1}"></div>
    </div>
    <div class="field"><label for="p-sizes">${p ? 'Добавить размеры' : 'Размеры'} — через запятую</label>
      <input id="p-sizes" class="input" placeholder="например: 98, 104, 110, 116">
      ${p ? `<span class="mut">Уже есть: ${p.variants.map((v) => esc(v.size)).join(', ') || 'нет'}</span>` : '<span class="mut">Остатки появятся после прихода товара</span>'}</div>
    ${p ? `<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="p-active" ${p.active ? 'checked' : ''}> Показывать на кассе</label>` : ''}
    <div class="acts"><button type="button" class="btn" data-act="close">Отмена</button>
      <button type="button" class="btn primary" data-act="saveP" data-p="${p?.id || ''}">Сохранить</button></div>`);
  Object.assign(acts, {
    close: closeModal,
    new: () => productForm(null),
    edit: (el) => productForm(state.products.find((p) => p.id === Number(el.dataset.p))),
    saveP: async (el) => {
      const id = Number(el.dataset.p) || 0;
      const body = {
        name: val('#p-name'), sku: val('#p-sku'), color: val('#p-color'), category: val('#p-cat'),
        price: Number(val('#p-price').replace(/\D/g, '')), cost: Number(val('#p-cost').replace(/\D/g, '') || 0),
        low_stock: Number(val('#p-low').replace(/\D/g, '') || 0),
        sizes: val('#p-sizes').split(',').map((s) => s.trim()).filter(Boolean),
        active: id ? document.getElementById('p-active').checked : true
      };
      try {
        await api(id ? 'PUT' : 'POST', id ? `/products/${id}` : '/products', body);
        closeModal(); toast('Сохранено');
        await loadCatalog(); state.products = await api('GET', '/products?all=1'); draw();
      } catch (e) { oops(e); }
    },
    stock: (el) => {
      const p = state.products.find((x) => x.id === Number(el.dataset.p));
      const v = p.variants.find((x) => x.id === Number(el.dataset.v));
      openModal(`<h2>Остаток: ${esc(p.name)}, ${esc(v.size)}</h2>
        <p style="margin:0" class="mut">Сейчас по системе: ${v.stock} шт. Для нового товара лучше оформить «Приход» — так сохранится поставщик и закупочная цена.</p>
        <div class="field"><label for="v-stock">Фактический остаток, шт</label><input id="v-stock" class="input" inputmode="numeric" value="${v.stock}"></div>
        <div class="field"><label for="v-note">Причина</label><input id="v-note" class="input" placeholder="например: пересчёт, брак"></div>
        <div class="acts"><button type="button" class="btn" data-act="close">Отмена</button>
          <button type="button" class="btn primary" data-act="saveStock" data-v="${v.id}">Сохранить</button></div>`);
    },
    saveStock: async (el) => {
      try {
        await api('POST', `/variants/${el.dataset.v}/stock`, { stock: Number(val('#v-stock').replace(/\D/g, '')), note: val('#v-note') });
        closeModal(); toast('Остаток исправлен');
        state.products = await api('GET', '/products?all=1'); draw();
      } catch (e) { oops(e); }
    }
  });
  inputs = {
    q: (el) => { const pos = el.selectionStart; state.q = el.value; draw(); const a = document.getElementById('s-q'); a.focus(); a.setSelectionRange(pos, pos); },
    cat: (el) => { state.cat = Number(el.value); draw(); },
    low: (el) => { state.lowOnly = el.checked; draw(); }
  };
  draw();
}

// ---------- приход ----------
async function pagePrihod(route) {
  await loadCatalog();
  const [suppliers, history] = await Promise.all([api('GET', '/suppliers'), api('GET', '/receipts')]);
  const R = state.receipt;
  if (!R.doc_date) R.doc_date = new Date().toLocaleDateString('ru-RU');
  let pickP = state.products[0]?.id || 0;
  const draw = () => {
    const prod = state.products.find((p) => p.id === pickP);
    const qty = R.lines.reduce((a, l) => a + l.qty, 0);
    const sum = R.lines.reduce((a, l) => a + l.qty * l.cost, 0);
    shell(route, {
      title: 'Новый приход товара',
      sub: 'После проведения остатки сразу увеличатся',
      body: `<div class="row">
        <section class="grow" style="display:flex;flex-direction:column;gap:16px">
          <div class="card grid3">
            <div class="field"><label for="r-sup">Поставщик</label><input id="r-sup" class="input" list="r-sups" value="${esc(R.supplier)}" data-in="sup">
              <datalist id="r-sups">${suppliers.map((s) => `<option value="${esc(s.name)}">`).join('')}</datalist></div>
            <div class="field"><label for="r-date">Дата поступления</label><input id="r-date" class="input" value="${esc(R.doc_date)}" data-in="date"></div>
            <div class="field"><label for="r-num">№ накладной</label><input id="r-num" class="input" value="${esc(R.doc_number)}" data-in="num"></div>
          </div>
          <div class="card" style="display:flex;flex-direction:column;gap:12px">
            <h2 style="margin:0">Добавить строку</h2>
            <div class="toolbar" style="align-items:flex-end">
              <div class="field" style="flex:2 1 240px"><label for="r-p">Товар</label><select id="r-p" class="input" data-ch="pickP">
                ${state.products.map((p) => `<option value="${p.id}" ${p.id === pickP ? 'selected' : ''}>${esc(p.name)}${p.color ? ' · ' + esc(p.color) : ''}</option>`).join('')}</select></div>
              <div class="field" style="flex:1 1 100px"><label for="r-v">Размер</label><select id="r-v" class="input">
                ${(prod?.variants || []).map((v) => `<option value="${v.id}">${esc(v.size)} (есть ${v.stock})</option>`).join('')}</select></div>
              <div class="field" style="flex:1 1 90px"><label for="r-q">Кол-во</label><input id="r-q" class="input" inputmode="numeric" value="1" data-enter="addLine"></div>
              <div class="field" style="flex:1 1 130px"><label for="r-c">Закупка за шт, ₸</label><input id="r-c" class="input" inputmode="numeric" value="${prod?.cost ?? ''}" data-enter="addLine"></div>
              <button type="button" class="btn primary" data-act="addLine">Добавить</button>
            </div>
            <span class="mut">Нет нужного размера или товара? Добавьте его в разделе «Товары и склад».</span>
          </div>
          <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Товар</th><th>Размер</th><th class="r">Кол-во</th><th class="r">Закупка за шт</th><th class="r">Сумма</th><th></th></tr></thead>
            <tbody>${R.lines.map((l, i) => `<tr><td class="b">${esc(l.name)}</td><td>${esc(l.size)}</td><td class="r">${l.qty} шт</td>
              <td class="r mut" style="font-size:14px">${money(l.cost)}</td><td class="r b">${money(l.qty * l.cost)}</td>
              <td class="r"><button type="button" class="btn small danger" data-act="delLine" data-i="${i}">Убрать</button></td></tr>`).join('')
              || '<tr><td colspan="6" class="empty">Строк пока нет</td></tr>'}</tbody></table></div>
          <div class="card"><h2>Прошлые приходы</h2>
            ${history.length ? history.map((h) => `<div class="kv"><span>${esc(dayLabel(h.day))} · ${esc(h.supplier || 'без поставщика')}${h.doc_number ? ' · № ' + esc(h.doc_number) : ''} · ${h.qty} шт</span><b>${money(h.total_cost)}</b></div>`).join('')
              : '<p class="empty">Приходов ещё не было</p>'}
          </div>
        </section>
        <aside class="side card check">
          <h2>Итог</h2>
          <div class="kv"><span class="mut" style="font-size:14px">Строк</span><span>${R.lines.length}</span></div>
          <div class="kv"><span class="mut" style="font-size:14px">Штук</span><span>${qty}</span></div>
          <div class="sumrow"><span style="font-weight:600">Сумма по закупке</span><span class="total" style="font-size:26px">${money(sum)}</span></div>
          <p class="mut" style="margin:0;font-size:13px">Отправка прихода в 1С появится на этапе «Обмен с 1С».</p>
          <button type="button" class="btn primary" style="padding:14px;font-size:16px" data-act="post" ${R.lines.length ? '' : 'disabled'}>Провести приход</button>
          ${R.lines.length ? '<button type="button" class="btn" data-act="reset">Очистить</button>' : ''}
        </aside></div>`
    });
  };
  Object.assign(acts, {
    addLine: () => {
      const prod = state.products.find((p) => p.id === pickP);
      const v = prod?.variants.find((x) => x.id === Number(val('#r-v')));
      const qty = Number(val('#r-q').replace(/\D/g, ''));
      const cost = Number(val('#r-c').replace(/\D/g, '') || 0);
      if (!v) return toast('У товара нет размеров. Добавьте их в «Товары и склад».', true);
      if (!qty) return toast('Укажите количество', true);
      const same = R.lines.find((l) => l.variant_id === v.id && l.cost === cost);
      if (same) same.qty += qty;
      else R.lines.push({ variant_id: v.id, name: prod.name + (prod.color ? ' · ' + prod.color : ''), size: v.size, qty, cost });
      draw();
    },
    delLine: (el) => { R.lines.splice(Number(el.dataset.i), 1); draw(); },
    reset: () => { state.receipt = { supplier: '', doc_number: '', doc_date: '', lines: [] }; pagePrihod(route); },
    post: async (el) => {
      el.disabled = true;
      try {
        const r = await api('POST', '/receipts', { supplier: R.supplier, doc_number: R.doc_number, doc_date: R.doc_date, items: R.lines.map((l) => ({ variant_id: l.variant_id, qty: l.qty, cost: l.cost })) });
        toast(`Приход проведён: ${r.qty} шт на ${money(r.total_cost)}`);
        state.receipt = { supplier: '', doc_number: '', doc_date: '', lines: [] };
        pagePrihod(route);
      } catch (e) { el.disabled = false; oops(e); }
    }
  });
  inputs = {
    sup: (el) => { R.supplier = el.value; },
    date: (el) => { R.doc_date = el.value; },
    num: (el) => { R.doc_number = el.value; },
    pickP: (el) => { pickP = Number(el.value); draw(); }
  };
  draw();
}

// ---------- продажи ----------
async function pageProdazhi(route) {
  if (!state.salesDay) state.salesDay = todayIso();
  const sales = await api('GET', '/sales?day=' + state.salesDay);
  const done = sales.filter((s) => s.status === 'done');
  const total = done.reduce((a, s) => a + s.total, 0);
  const today = state.salesDay === todayIso();
  const canRefund = (s) => s.status === 'done' && (state.me.can.refundAny || (today && s.seller === state.me.name));
  shell(route, {
    title: 'Продажи',
    sub: `${done.length} ${plural(done.length, 'чек', 'чека', 'чеков')} на ${money(total)}${state.me.can.reportsAll ? '' : ' · только ваши'}`,
    tools: `<label for="d-day" class="sr">Дата</label><input id="d-day" type="date" class="input" style="width:auto" value="${state.salesDay}" max="${todayIso()}" data-ch="day">`,
    body: `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Время</th><th>Чек</th><th>Продавец</th><th>Что купили</th><th>Оплата</th><th class="r">Сумма</th><th></th></tr></thead>
      <tbody>${sales.map((s) => `<tr class="${s.status === 'refunded' ? 'refunded' : ''}">
        <td>${esc(s.time)}</td><td>№ ${s.id}</td><td>${esc(s.seller)}</td>
        <td>${s.items.map((i) => `${esc(i.name)}, ${esc(i.size)}${i.qty > 1 ? ' × ' + i.qty : ''}`).join('<br>')}</td>
        <td>${PAY[s.payment]}</td>
        <td class="r b">${money(s.total)}${s.discount ? `<div class="mut">скидка ${money(s.discount)}</div>` : ''}</td>
        <td class="r">${s.status === 'refunded' ? '<span class="tag">возврат</span>' : canRefund(s) ? `<button type="button" class="btn small" data-act="refund" data-id="${s.id}" data-sum="${s.total}">Возврат</button>` : ''}</td>
      </tr>`).join('') || '<tr><td colspan="7" class="empty">Продаж за этот день нет</td></tr>'}</tbody></table></div>`
  });
  Object.assign(acts, {
    close: closeModal,
    refund: (el) => openModal(`<h2>Возврат по чеку № ${esc(el.dataset.id)}</h2>
      <p style="margin:0">Вернуть покупателю ${money(el.dataset.sum)}? Вещи вернутся на склад. Деньги возвращаются через Kaspi или из кассы как обычно.</p>
      <div class="acts"><button type="button" class="btn" data-act="close">Отмена</button>
        <button type="button" class="btn primary" data-act="refundGo" data-id="${esc(el.dataset.id)}">Оформить возврат</button></div>`),
    refundGo: async (el) => {
      try { await api('POST', `/sales/${el.dataset.id}/refund`, {}); closeModal(); toast('Возврат оформлен'); render(); } catch (e) { oops(e); }
    }
  });
  inputs = { day: (el) => { state.salesDay = el.value || todayIso(); render(); } };
}

// ---------- отчёты ----------
async function pageOtchety(route) {
  const r = await api('GET', '/reports?period=' + state.period);
  const all = state.me.can.reportsAll;
  const pname = { day: 'сегодня', week: 'за 7 дней', month: 'за 30 дней' }[state.period];
  const prevName = { day: 'вчера', week: 'прошлые 7 дней', month: 'прошлые 30 дней' }[state.period];
  const max = Math.max(1, ...r.series.map((d) => d.revenue));
  const sellerMax = Math.max(1, ...(r.sellers || []).map((s) => s.revenue));
  shell(route, {
    title: 'Отчёты',
    sub: all ? 'Данные обновляются сразу после каждой продажи' : 'Ваши продажи',
    tools: `<div class="seg" role="group" aria-label="Период">${[['day', 'Сегодня'], ['week', 'Неделя'], ['month', 'Месяц']].map(([k, v]) =>
      `<button type="button" class="${state.period === k ? 'on' : ''}" aria-pressed="${state.period === k}" data-act="period" data-p="${k}">${v}</button>`).join('')}</div>`,
    body: `
      <div class="kpis">
        <div class="kpi"><span class="l">Выручка ${pname}</span><span class="v">${money(r.revenue)}</span><span class="n ${r.revenue >= r.prev_revenue ? 'up' : ''}">${prevName} ${money(r.prev_revenue)}</span></div>
        <div class="kpi"><span class="l">Чеков</span><span class="v">${r.checks}</span><span class="n">возвратов: ${r.refunds}</span></div>
        <div class="kpi"><span class="l">Средний чек</span><span class="v">${money(r.avg)}</span><span class="n">продано вещей: ${r.items_sold}</span></div>
        ${all ? `<div class="kpi"><span class="l">Валовая прибыль</span><span class="v">${money(r.profit)}</span><span class="n">выручка минус закупка</span></div>` : ''}
        ${r.wa_first_reply ? `<div class="kpi"><span class="l">Первый ответ в WhatsApp · 7 дней</span><span class="v">${r.wa_first_reply.avg_min == null ? '—' : r.wa_first_reply.avg_min + ' мин'}</span><span class="n ${r.wa_first_reply.total > r.wa_first_reply.answered ? 'bad' : ''}">в среднем · ответили ${r.wa_first_reply.answered} из ${r.wa_first_reply.total}</span></div>` : ''}
        <div class="kpi"><span class="l">На складе</span><span class="v">${num(r.stock_units)} шт</span><span class="n ${r.low.length ? 'bad' : ''}">${r.low.length ? `заканчивается: ${r.low.length}` : `${r.models} моделей`}</span></div>
      </div>
      <div class="row">
        <section class="card grow" aria-label="Выручка по дням">
          <div class="sumrow"><h2>Выручка за 14 дней</h2><span class="mut">₸</span></div>
          <div class="bars">${r.series.map((d, i) => `<div class="bar ${i === r.series.length - 1 ? 'last' : ''}"><span>${d.revenue ? num(Math.round(d.revenue / 1000)) + 'k' : ''}</span>
            <i style="height:${Math.round(d.revenue / max * 160)}px" title="${esc(dayLabel(d.day))}: ${money(d.revenue)}"></i></div>`).join('')}</div>
          <div class="bar-days">${r.series.map((d) => `<span>${esc(dayLabel(d.day))}</span>`).join('')}</div>
        </section>
        <section class="card side" aria-label="Оплаты и продавцы" style="display:flex;flex-direction:column;gap:12px">
          ${all ? `<h2 style="margin:0">Продавцы ${pname}</h2>
            ${(r.sellers || []).map((s) => `<div style="display:flex;flex-direction:column;gap:6px">
              <div class="sumrow"><b>${esc(s.name)}</b><span>${money(s.revenue)} · ${s.checks} ${plural(s.checks, 'чек', 'чека', 'чеков')}</span></div>
              <div class="meter"><i style="width:${Math.round(s.revenue / sellerMax * 100)}%"></i></div></div>`).join('') || '<p class="empty">Продаж нет</p>'}` : ''}
          <h2 style="margin:${all ? '8px' : '0'} 0 0">Оплаты</h2>
          ${Object.entries(PAY).map(([k, v]) => { const p = r.payments.find((x) => x.payment === k); return `<div class="kv"><span>${v}</span><b>${money(p?.sum || 0)}</b></div>`; }).join('')}
        </section>
      </div>
      <div class="row">
        <section class="card grow" aria-label="Топ товаров"><h2>Топ-5 товаров ${pname}</h2>
          ${r.top.length ? `<table class="tbl"><thead><tr><th>Товар</th><th class="r">Продано</th><th class="r">Выручка</th></tr></thead>
            <tbody>${r.top.map((t) => `<tr><td>${esc(t.name)}</td><td class="r">${t.qty} шт</td><td class="r b">${money(t.revenue)}</td></tr>`).join('')}</tbody></table>`
            : '<p class="empty">Продаж пока нет</p>'}
        </section>
        <section class="card side" aria-label="Заканчивается"><h2>Заканчивается</h2>
          ${r.low.length ? r.low.map((l) => `<div class="kv"><span>${esc(l.name)}, ${esc(l.size)}</span><b style="color:#B3261E">${l.stock} шт</b></div>`).join('') : '<p class="empty">Всё в наличии</p>'}
          ${state.me.can.receive && r.low.length ? '<a class="btn" style="display:block;text-align:center;margin-top:12px;text-decoration:none;color:#1557AD" href="#/prihod">Оформить приход</a>' : ''}
        </section>
      </div>`
  });
  acts.period = (el) => { state.period = el.dataset.p; render(); };
}

// ---------- сотрудники ----------
const ROLES = { seller: 'продавец', manager: 'руководитель', owner: 'владелец', dev: 'разработчик' };
const PERMS_TABLE = [
  ['Продавать на кассе, оформлять возврат', 'свои за день', 'да', 'да', '—'],
  ['Видеть остатки и цены продажи', 'да', 'да', 'да', 'да'],
  ['Видеть закупочные цены и прибыль', '—', 'да', 'да', '—'],
  ['Добавлять товары, проводить приход', '—', 'да', 'да', '—'],
  ['Отчёты по магазину', 'только свои', 'да', 'да', '—'],
  ['Скидки больше 10%', '—', 'да', 'да', '—'],
  ['Сотрудники и права', '—', '—', 'да', '—'],
  ['Система: версия, резервные копии', '—', '—', 'да', 'да']
];

async function pageStaff(route) {
  const users = await api('GET', '/users');
  shell(route, {
    title: 'Сотрудники и доступ',
    sub: 'Этот раздел видит только владелец',
    tools: '<button type="button" class="btn primary" data-act="new">+ Добавить сотрудника</button>',
    body: `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Сотрудник</th><th>Роль</th><th>Вход</th><th>Последняя продажа</th><th></th></tr></thead>
      <tbody>${users.map((u) => `<tr${u.active ? '' : ' style="opacity:.55"'}>
        <td class="b">${esc(u.name)}${u.active ? '' : ' <span class="tag">отключён</span>'}</td>
        <td><span class="tag role-${u.role}">${ROLES[u.role]}</span></td>
        <td>${u.has_password ? 'логин ' + esc(u.login) : '<span class="tag few">ждёт пароль по ссылке</span>'}</td>
        <td class="mut" style="font-size:14px">${esc(u.last_sale || '—')}</td>
        <td class="r"><button type="button" class="btn small" data-act="edit" data-id="${u.id}">Изменить</button></td></tr>`).join('')}</tbody></table></div>
      <section class="card" style="overflow-x:auto"><h2>Что может каждая роль</h2>
        <table class="tbl"><thead><tr><th>Действие</th><th>Продавец</th><th>Руководитель</th><th>Владелец</th><th>Разработчик</th></tr></thead>
        <tbody>${PERMS_TABLE.map((row) => `<tr><td>${row[0]}</td>${row.slice(1).map((c) => `<td style="color:${c === '—' ? '#8A919B' : c === 'да' ? '#0E6B4D' : '#6A4A00'};font-weight:600">${c}</td>`).join('')}</tr>`).join('')}</tbody></table>
      </section>
      <section class="card" style="overflow-x:auto"><h2>Журнал просмотров карточек клиентов</h2>
        <p class="mut" style="margin-top:0">Кто и когда открывал карточку клиента (чат или сделку). Повторные открытия одной карточки — не чаще раза в 10 минут. Последние 300.</p>
        <div id="audit-views" class="mut">Загрузка…</div>
      </section>`
  });
  api('GET', '/audit/views').then((a) => {
    const el = document.getElementById('audit-views');
    if (!el) return;
    el.innerHTML = a.views.length ? `<table class="tbl"><thead><tr><th>Когда (Астана)</th><th>Сотрудник</th><th>Роль</th><th>Клиент</th><th>Где</th><th>Адрес</th></tr></thead>
      <tbody>${a.views.map((v) => `<tr><td>${esc(v.at)}</td><td>${esc(v.user)}</td><td>${esc(v.role)}</td><td class="b">${esc(v.client)}</td><td>${esc(v.via)}</td><td class="mut">${esc(v.ip)}</td></tr>`).join('')}</tbody></table>`
      : '<p class="empty">Просмотров пока нет</p>';
  }).catch((e) => { const el = document.getElementById('audit-views'); if (el) el.textContent = e.message; });
  const form = (u) => {
    openModal(`<h2>${u ? 'Изменить: ' + esc(u.name) : 'Новый сотрудник'}</h2>
      <div class="field"><label for="u-name">Имя</label><input id="u-name" class="input" value="${esc(u?.name)}"></div>
      <div class="field"><label for="u-role">Роль</label><select id="u-role" class="input" data-ch="role">
        ${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${(u?.role || 'seller') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      <div id="u-extra"></div>
      ${u ? `<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="u-active" ${u.active ? 'checked' : ''}> Доступ включён</label>` : ''}
      <div id="u-link"></div>
      <div class="acts"><button type="button" class="btn" data-act="close">Закрыть</button>
        <button type="button" class="btn primary" data-act="save" data-id="${u?.id || ''}">Сохранить</button></div>`);
    const extra = () => {
      const role = val('#u-role');
      document.getElementById('u-extra').innerHTML = `<div class="field"><label for="u-login">Логин${u?.login ? '' : ' (можно не заполнять — сотрудник придумает сам)'}</label><input id="u-login" class="input" value="${esc(u?.login)}" autocomplete="off"></div>
           <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="u-invite" ${u?.has_password ? '' : 'checked'}> Создать ссылку, по которой сотрудник задаст пароль</label>`;
    };
    extra();
    inputs.role = extra;
  };
  Object.assign(acts, {
    close: () => { closeModal(); render(); },
    new: () => form(null),
    edit: (el) => form(users.find((x) => x.id === Number(el.dataset.id))),
    save: async (el) => {
      const id = Number(el.dataset.id) || 0;
      const body = { name: val('#u-name'), role: val('#u-role') };
      if (id) body.active = document.getElementById('u-active').checked;
      if (val('#u-login')) body.login = val('#u-login');
      body.invite = !!document.getElementById('u-invite')?.checked;
      try {
        const r = await api(id ? 'PUT' : 'POST', id ? `/users/${id}` : '/users', body);
        if (r.invite) {
          document.getElementById('u-link').innerHTML = `<p class="note" style="word-break:break-all">Отправьте сотруднику эту ссылку — она действует 2 дня и сработает один раз:<br><b>${esc(r.invite)}</b></p>`;
          el.remove();
          toast('Сохранено');
        } else { closeModal(); toast('Сохранено'); render(); }
      } catch (e) { oops(e); }
    }
  });
}

// ---------- система ----------
async function pageSystem(route) {
  const s = await api('GET', '/system');
  shell(route, {
    title: 'Система',
    body: `<div class="kpis">
      <div class="kpi"><span class="l">Версия CRM</span><span class="v">${esc(s.version)}</span><span class="n">Node.js ${esc(s.node)}</span></div>
      <div class="kpi"><span class="l">Размер базы</span><span class="v">${(s.db_size / 1024 / 1024).toFixed(1)} МБ</span><span class="n">работает ${Math.floor(s.uptime / 3600)} ч</span></div>
      <div class="kpi"><span class="l">Резервных копий</span><span class="v">${s.backups.length}</span><span class="n">каждую ночь, хранятся 14</span></div>
    </div>
    <section class="card"><h2>Резервные копии</h2>${s.backups.map((b) => `<div class="kv"><span>${esc(b)}</span></div>`).join('') || '<p class="empty">Первая копия появится ночью</p>'}</section>`
  });
}

// ---------- чаты и заявки (WhatsApp) ----------
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target.id === 'wa-text' && acts.send) { e.preventDefault(); acts.send(document.querySelector('[data-act="send"]')); }
});
let chatTimers = [];
function chatStop() { chatTimers.forEach((t) => clearInterval(t)); chatTimers = []; }
const chatEvery = (fn, ms) => chatTimers.push(setInterval(() => { if (!location.hash.startsWith('#/chaty')) return chatStop(); fn(); }, ms));
const STAGE_TAG = { new: 'few', work: '', pay: 'role-manager', won: 'role-owner', lost: 'zero' };
function fmtTs(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000 + 5 * 3600e3);
  const today = todayIso() === d.toISOString().slice(0, 10);
  return (today ? '' : d.toISOString().slice(8, 10) + '.' + d.toISOString().slice(5, 7) + ' ') + d.toISOString().slice(11, 16);
}
const KIND = { image: '📷 Фото', audio: '🎤 Голосовое', video: '🎬 Видео', document: '📎 Файл', sticker: 'Стикер', other: 'Сообщение' };

async function tgBlock() {
  try {
    const t = await api('GET', '/tg');
    const linked = t.links.length > 0;
    const st = t.status !== 'ok'
      ? `<span class="mut">Бот уведомлений ещё не подключён${t.canConfigure ? ' — подключите его в разделе «WhatsApp»' : ' — его подключает владелец'}.</span>`
      : linked ? `<span class="pill ok">🔔 Уведомления приходят в Telegram${t.links[0].tg_name ? ' · ' + esc(t.links[0].tg_name) : ''}</span>
          <button type="button" class="btn small" data-act="tgOff">Отключить</button>`
        : `<span class="mut">Новые клиенты будут приходить в Telegram с кнопкой «Взял».</span>
          <button type="button" class="btn small primary" data-act="tgOn">Подключить мой Telegram</button>`;
    return `<div class="card toolbar" style="padding:14px 20px">${st}<span id="tg-link"></span></div>`;
  } catch { return ''; }
}

async function pageChaty(route, rest) {
  chatStop();
  if (rest && rest[0]) return pageDeal(route, Number(rest[0]));
  if (!state.chatTab) state.chatTab = 'free';
  const [d, tgHtml] = await Promise.all([api('GET', '/deals?tab=' + state.chatTab), tgBlock()]);
  const tabs = [['funnel', 'Воронка'], ['free', `Ничьи · ${d.counts.free}`], ['mine', `Мои · ${d.counts.mine}`]].concat(d.all ? [['all', 'Все открытые']] : [], [['closed', 'Закрытые']]);
  const rows = d.deals.map((x) => `<tr style="cursor:pointer" data-act="open" data-id="${x.id}">
      <td><div class="b">${esc(x.client || 'Без имени')}${x.needs_manager ? ' <span class="tag zero">🙋 нужен менеджер</span>' : ''}${x.review_note ? ' <span class="tag few" title="Проверьте: возможно, это тот же клиент">⚠️ проверить</span>' : ''}${x.do_not_contact ? ' <span class="tag zero">не писать</span>' : ''}</div>
        <div class="mut">№${x.id} · WhatsApp</div></td>
      <td style="max-width:420px"><span class="mut" style="font-size:13px">${x.last_dir === 'out' ? 'Вы: ' : x.last_dir === 'ai' ? '🤖 ИИ: ' : ''}</span>${esc(KIND[x.last_text] || x.last_text || '')}</td>
      <td><span class="tag ${STAGE_TAG[x.stage]}">${esc(d.stages[x.stage])}</span></td>
      <td>${x.taker ? esc(x.taker) : '<span class="tag few">ничья</span>'}</td>
      <td class="r mut" style="font-size:13px">${fmtTs(x.last_at)}</td></tr>`).join('');
  shell(route, {
    title: 'Сделки',
    sub: 'Клиенты из WhatsApp. Новая сделка появляется сама, как только клиент напишет. Переписываться удобнее в «Чатах».',
    tools: `<div class="seg" role="group" aria-label="Список">${tabs.map(([k, v]) => `<button type="button" class="${state.chatTab === k ? 'on' : ''}" aria-pressed="${state.chatTab === k}" data-act="tab" data-t="${k}">${v}</button>`).join('')}</div>`,
    body: `${tgHtml}
      ${state.chatTab === 'funnel' ? funnelHtml(d) : `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Клиент</th><th>Последнее сообщение</th><th>Этап</th><th>Ведёт</th><th class="r">Когда</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="5" class="empty">${state.chatTab === 'free' ? 'Новых клиентов нет — все разобраны 👍' : 'Здесь пока пусто'}</td></tr>`}</tbody></table></div>`}`
  });
  Object.assign(acts, {
    tab: (el) => { state.chatTab = el.dataset.t; render(); },
    open: (el) => go('chaty/' + el.dataset.id),
    tgOn: async () => {
      try {
        const r = await api('POST', '/tg/connect', {});
        document.getElementById('tg-link').innerHTML = `<a class="btn small primary" href="${esc(r.url)}" target="_blank" rel="noopener">Открыть бота в Telegram ↗</a>
          <span class="mut">Нажмите в боте «Запустить». Ссылка личная, действует 30 минут.</span>`;
      } catch (e) { oops(e); }
    },
    tgOff: async () => { try { await api('DELETE', '/tg/me'); toast('Telegram отключён'); render(); } catch (e) { oops(e); } }
  });
  chatEvery(async () => {
    if (document.querySelector('.modal-bg')) return;
    try { const n = await api('GET', '/deals?tab=' + state.chatTab); if (n.deals.length !== d.deals.length || (n.deals[0] && d.deals[0] && n.deals[0].last_at !== d.deals[0].last_at)) render(); } catch { /* позже */ }
  }, 15000);
}

function msgHtml(x) {
  const who = x.direction === 'in' ? 'Клиент' : x.ai ? '🤖 ИИ' : x.source === 'crm' ? 'CRM' + (x.author ? ' · ' + esc(x.author) : '') : 'С телефона проекта';
  const wait = { pending: '⏳ Файл загружается…', too_big: 'Файл больше 16 МБ — откройте его в телефоне', failed: 'Не удалось получить файл — откройте его в телефоне' }[x.media_status];
  let media = '';
  if (x.kind !== 'text' && x.kind !== 'other') {
    if (!x.media_url) media = `<div class="mut">${KIND[x.kind] || ''}${wait ? ' · ' + wait : ''}</div>`;
    else if (x.kind === 'image' || x.kind === 'sticker') media = `<a href="${x.media_url}" target="_blank" rel="noopener"><img src="${x.media_url}" alt="${KIND[x.kind]}" loading="lazy" style="max-width:${x.kind === 'sticker' ? 120 : 260}px;max-height:320px;border-radius:10px;display:block"></a>`;
    else if (x.kind === 'audio') media = `<audio controls preload="none" src="${x.media_url}" style="max-width:260px"></audio>${x.media_seconds ? `<div class="mut">${x.media_seconds} с</div>` : ''}`;
    else if (x.kind === 'video') media = `<video controls preload="none" playsinline src="${x.media_url}" style="max-width:260px;border-radius:10px"></video>`;
    else media = `<a href="${x.media_url}" class="btn small">📎 Скачать файл</a>`;
  }
  const text = x.text ? `<div class="msg-text">${esc(x.text)}</div>` : '';
  const err = x.status === 'failed' ? `<div style="color:#B3261E;font-weight:600;font-size:13px">❌ Не отправлено${x.error ? ': ' + esc(x.error) : ''}</div>` : '';
  return `<div class="msg ${x.direction}${x.ai ? ' ai' : ''}${x.status === 'failed' ? ' failed' : ''}"><div class="msg-who">${who} · ${fmtTs(x.ts)}</div>${media}${text}${err}</div>`;
}

async function pageDeal(route, id) {
  let v;
  try { v = await api('GET', '/deals/' + id); } catch (e) { oops(e); return go('chaty'); }
  const sideHtml = () => {
    const d = v.deal, c = v.client;
    const fr = d.first_reply_min != null ? `через <b>${d.first_reply_min} мин</b>`
      : d.first_in_at ? `<span style="color:#B3261E">ещё не ответили (ждёт ${Math.max(0, Math.round((Date.now() / 1000 - d.first_in_at) / 60))} мин)</span>` : '—';
    return `<h2>Сделка №${d.id}</h2>
      ${d.needs_manager ? '<p class="note">🙋 ИИ позвал менеджера — клиенту нужен живой ответ.</p>' : ''}
      ${c.review_note ? `<p class="note">⚠️ ${esc(c.review_note)}<br><button type="button" class="btn small" style="margin-top:8px" data-act="reviewed">Проверено</button></p>` : ''}
      <div class="kv"><span class="mut">Телефон</span><span>${c.phone ? esc(c.phone) : '<span class="mut">скрыт — клиент пишет через WhatsApp-ID</span>'}</span></div>
      <div class="kv"><span class="mut">Источник</span><span>WhatsApp</span></div>
      <div class="kv"><span class="mut">Первый ответ</span><span>${fr}</span></div>
      <div class="kv"><span class="mut">Ведёт</span><span>${d.taker ? esc(d.taker) : '<span class="tag few">ничья</span>'}</span></div>
      ${v.can.take ? '<button type="button" class="btn go" data-act="take">✋ Взял</button>' : ''}
      <div class="field"><label for="d-stage">Этап</label><select id="d-stage" class="input" data-ch="stage" ${v.can.stage ? '' : 'disabled'}>
        ${Object.entries(v.stages).map(([k, n]) => `<option value="${k}" ${d.stage === k ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>
      ${v.can.write ? `<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" data-ch="dnc" ${c.do_not_contact ? 'checked' : ''}> Не писать этому клиенту</label>`
        : c.do_not_contact ? '<span class="tag zero">Не писать этому клиенту</span>' : ''}`;
  };
  const replyHtml = () => {
    if (v.can.reply) return `<div class="field"><label for="wa-text">Ответ клиенту (уйдёт с номера проекта)</label>
        <textarea id="wa-text" class="input" rows="3" maxlength="4000" placeholder="Напишите ответ… Ctrl+Enter — отправить"></textarea></div>
        <div class="toolbar"><button type="button" class="btn primary" data-act="send">Отправить</button><span class="mut" id="send-state"></span></div>`;
    if (v.client.do_not_contact) return '<p class="note">Клиент отмечен «Не писать этому клиенту» — отправка выключена.</p>';
    if (v.can.take) return '<p class="note">Чтобы ответить, нажмите «Взял».</p>';
    if (!v.can.write) return '<p class="note">Эту сделку ведёт другой сотрудник.</p>';
    return '<p class="note">Клиент ещё не писал нам — отвечать можно только в чат, где клиент написал сам.</p>';
  };
  let lastSig = '';
  const drawMsgs = () => {
    const box = document.getElementById('msgs');
    if (!box) return;
    const sig = v.messages.map((x) => x.id + x.media_status + x.status).join(',');
    if (sig === lastSig) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.innerHTML = v.messages.map(msgHtml).join('') || '<p class="empty">Сообщений пока нет</p>';
    if (!lastSig || nearBottom) box.scrollTop = box.scrollHeight;
    lastSig = sig;
  };
  shell(route, {
    title: esc(v.client.name || 'Клиент без имени'),
    sub: `WhatsApp · ${esc(v.stages[v.deal.stage])}${v.deal.taker ? ' · ведёт ' + esc(v.deal.taker) : ''}`,
    tools: '<a class="btn" href="#/chaty">← Все чаты</a>',
    body: `<div class="row">
      <section class="card grow" style="display:flex;flex-direction:column;gap:12px">
        <div id="msgs" class="msgs" aria-live="polite"></div>
        <div id="reply">${replyHtml()}</div>
      </section>
      <aside class="side card" id="side" style="display:flex;flex-direction:column;gap:12px">${sideHtml()}</aside></div>`
  });
  drawMsgs();
  const refresh = async (full) => {
    try {
      const n = await api('GET', '/deals/' + id);
      const canChanged = JSON.stringify(n.can) !== JSON.stringify(v.can) || n.client.do_not_contact !== v.client.do_not_contact;
      v = n; drawMsgs();
      document.getElementById('side').innerHTML = sideHtml();
      if (full || canChanged) document.getElementById('reply').innerHTML = replyHtml();
    } catch { /* следующая попытка */ }
  };
  Object.assign(acts, {
    take: async (el) => { el.disabled = true; try { await api('POST', `/deals/${id}/take`, {}); toast('Сделка ваша ✅'); render(); } catch (e) { oops(e); render(); } },
    send: async (el) => {
      const t = val('#wa-text').trim();
      if (!t) return toast('Напишите ответ', true);
      el.disabled = true; document.getElementById('send-state').textContent = 'Отправляю…';
      try { await api('POST', `/deals/${id}/reply`, { text: t }); document.getElementById('wa-text').value = ''; document.getElementById('send-state').textContent = 'Отправлено ✓'; }
      catch (e) { document.getElementById('send-state').textContent = ''; oops(e); }
      el.disabled = false; await refresh(false);
    },
    reviewed: async () => { try { await api('PUT', '/deals/' + id, { review_done: true }); await refresh(false); } catch (e) { oops(e); } }
  });
  inputs = {
    stage: async (el) => { try { await api('PUT', '/deals/' + id, { stage: el.value }); toast('Этап: ' + v.stages[el.value]); render(); } catch (e) { oops(e); render(); } },
    dnc: async (el) => { try { await api('PUT', '/deals/' + id, { do_not_contact: el.checked }); toast(el.checked ? 'Клиенту больше не пишем' : 'Писать снова можно'); await refresh(true); } catch (e) { oops(e); } }
  };
  chatEvery(() => refresh(false), 5000);
}

// ---------- «Чаты»: все переписки в одном окне ----------
let messTimers = [];
function messStop() { messTimers.forEach((t) => clearInterval(t)); messTimers = []; document.onvisibilitychange = null; }
const messEvery = (fn, ms) => messTimers.push(setInterval(() => { if (!location.hash.startsWith('#/chats')) return messStop(); fn(); }, ms));

async function pageChats(route, rest) {
  messStop();
  const S = state.mess || (state.mess = { tab: state.me.can.chatsAll ? 'all' : 'all', q: '' });
  const openId = rest && rest[0] ? Number(rest[0]) : 0;
  let [list, tpl] = await Promise.all([api('GET', `/chats?tab=${S.tab}&q=${encodeURIComponent(S.q)}`), api('GET', '/templates').catch(() => ({ templates: [], canEdit: false }))]);
  let chat = null;
  if (openId) { try { chat = await api('GET', '/chats/' + openId); } catch (e) { oops(e); return go('chats'); } }
  const tabs = [['mine', 'Мои'], ['free', 'Ничьи'], ['all', 'Все']];
  shell(route, {
    title: 'Чаты',
    sub: 'Все переписки WhatsApp в одном окне. Новые сообщения появляются сами.',
    body: `<div class="mess ${openId ? 'show-chat' : 'show-list'}" id="mess">
      <section class="mess-list card" aria-label="Список чатов">
        <div class="mess-tools">
          <label for="m-q" class="sr">Поиск по имени</label>
          <input id="m-q" type="search" class="input" placeholder="Поиск по имени" value="${esc(S.q)}" data-in="mq" autocomplete="off">
          <div class="seg" role="group" aria-label="Фильтр">${tabs.map(([k, n]) => `<button type="button" class="${S.tab === k ? 'on' : ''}" aria-pressed="${S.tab === k}" data-act="mtab" data-t="${k}">${n} <span class="mut" id="cnt-${k}"></span></button>`).join('')}</div>
        </div>
        <div id="m-list" class="mess-items" role="list"></div>
      </section>
      <section class="mess-chat card" aria-label="Переписка">${openId ? `
        <header class="mess-head"><button type="button" class="btn small mess-back" data-act="mback" aria-label="Назад к списку">←</button>
          <div style="flex:1;min-width:0"><b id="m-name"></b><div class="mut" id="m-sub"></div></div>
          <button type="button" class="btn small mess-info" data-act="minfo" aria-label="Сделка">ⓘ</button></header>
        <div id="msgs" class="msgs mess-msgs" aria-live="polite"></div>
        <div id="m-reply"></div>` : '<p class="empty" style="margin:auto">Выберите чат слева</p>'}
      </section>
      <aside class="mess-deal card" id="m-deal" aria-label="Сделка">${openId ? '' : '<p class="empty">Здесь будет карточка сделки</p>'}</aside>
    </div>`
  });

  // --- список ---
  const drawList = (d) => {
    for (const [k] of tabs) { const el = document.getElementById('cnt-' + k); if (el) el.textContent = d.counts[k] ? '· ' + d.counts[k] : ''; }
    const box = document.getElementById('m-list');
    if (!box) return;
    box.innerHTML = d.chats.map((c) => `<a role="listitem" href="#/chats/${c.client_id}" class="mess-item ${c.client_id === openId ? 'on' : ''} ${c.unread ? 'unread' : ''}">
        <div class="mi-top"><b class="mi-name">${esc(c.name || 'Без имени')}</b><span class="mut">${fmtTs(c.last_ts)}</span></div>
        <div class="mi-bot"><span class="mi-text">${c.last_dir === 'out' ? '<span class="mut">Вы: </span>' : c.last_dir === 'ai' ? '<span class="mut">🤖 ИИ: </span>' : ''}${esc(KIND[c.last_kind] && c.last_kind !== 'text' ? KIND[c.last_kind] : (c.last_text || ''))}</span>
          ${c.unread ? `<span class="badge" aria-label="Непрочитанных: ${c.unread}">${c.unread}</span>` : ''}</div>
        <div class="mi-tags">${c.deal_id ? `<span class="tag ${STAGE_TAG[c.stage]}">${esc(d.stages[c.stage])}</span>` : '<span class="tag">без сделки</span>'}
          ${c.deal_id && !c.assigned_to && c.is_open ? '<span class="tag few">ничья</span>' : c.taker ? `<span class="mut">${esc(c.taker)}</span>` : ''}
          ${c.needs_manager ? '<span class="tag zero">🙋 нужен менеджер</span>' : ''}${c.do_not_contact ? '<span class="tag zero">не писать</span>' : ''}${c.review_note ? '<span class="tag few">⚠️</span>' : ''}</div></a>`).join('')
      || `<p class="empty">${S.q ? 'Никого не нашли' : 'Чатов пока нет'}</p>`;
    document.title = (d.counts.unread ? `(${d.counts.unread}) ` : '') + 'Чаты · Кит';
  };
  drawList(list);
  const reloadList = async () => { try { drawList(await api('GET', `/chats?tab=${S.tab}&q=${encodeURIComponent(S.q)}`)); } catch { /* позже */ } };

  // --- переписка и сделка ---
  let lastSig = '', lastCan = '', lastRead = 0;
  const markRead = () => {
    if (!chat || document.visibilityState !== 'visible' || !chat.messages.length) return;
    const maxId = Math.max(...chat.messages.map((x) => x.id));
    if (maxId <= lastRead) return;
    lastRead = maxId;
    api('POST', `/chats/${openId}/read`, { last_id: maxId }).then(reloadList).catch(() => {});
  };
  const drawChat = () => {
    if (!chat) return;
    const dl = chat.deal, c = chat.client;
    document.getElementById('m-name').textContent = c.name || 'Клиент без имени';
    document.getElementById('m-sub').textContent = 'WhatsApp' + (dl ? ' · ' + chat.stages[dl.stage] + (dl.taker ? ' · ведёт ' + dl.taker : ' · ничья') : ' · без сделки');
    const box = document.getElementById('msgs');
    const sig = chat.messages.map((x) => x.id + x.media_status + x.status).join(',');
    if (sig !== lastSig) {
      const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      box.innerHTML = chat.messages.map(msgHtml).join('') || '<p class="empty">Сообщений пока нет</p>';
      if (!lastSig || nearBottom) box.scrollTop = box.scrollHeight;
      lastSig = sig;
    }
    const canSig = JSON.stringify(chat.can) + c.do_not_contact;
    if (canSig !== lastCan) { document.getElementById('m-reply').innerHTML = replyHtml(); lastCan = canSig; }
    const deal = document.getElementById('m-deal');
    if (!deal.contains(document.activeElement) || document.activeElement === document.body) deal.innerHTML = dealHtml();
    markRead();
  };
  const replyHtml = () => {
    const c = chat.client;
    if (chat.can.reply) return `<div class="mess-reply">
        <label for="wa-text" class="sr">Ответ клиенту</label>
        <textarea id="wa-text" class="input" rows="2" maxlength="4000" placeholder="Ответ уйдёт с номера проекта… Ctrl+Enter — отправить"></textarea>
        <div class="toolbar"><button type="button" class="btn" data-act="tplOpen" aria-expanded="false">📋 Заготовки</button>
          <button type="button" class="btn primary" data-act="send">Отправить</button><span class="mut" id="send-state"></span></div>
        <div id="tpl-box" class="tpl-box" hidden></div></div>`;
    if (!chat.deal) return '<p class="note">У клиента нет сделки — отвечать отсюда нельзя.</p>';
    if (c.do_not_contact) return '<p class="note">Клиент отмечен «Не писать этому клиенту» — отправка выключена.</p>';
    if (chat.can.take) return '<p class="note">Чтобы ответить, нажмите «Взял» справа (на телефоне — ⓘ).</p>';
    if (!chat.can.write) return '<p class="note">Этот чат ведёт другой сотрудник.</p>';
    return '<p class="note">Клиент ещё не писал нам — отвечать можно только в чат, где клиент написал сам.</p>';
  };
  const dealHtml = () => {
    const dl = chat.deal, c = chat.client, w = chat.can.write;
    if (!dl) return `<h2>Сделки нет</h2><p class="mut">Это старая переписка без сделки.</p>`;
    const fr = dl.first_reply_min != null ? `через ${dl.first_reply_min} мин` : dl.first_in_at ? `<span style="color:#B3261E">ещё не ответили</span>` : '—';
    return `<div class="mess-deal-head"><h2 style="margin:0">Сделка №${dl.id}</h2><button type="button" class="btn small mess-close" data-act="minfo" aria-label="Закрыть">✕</button></div>
      ${c.review_note ? `<p class="note">⚠️ ${esc(c.review_note)}</p>` : ''}
      <div class="kv"><span class="mut">Телефон</span><span>${c.phone ? esc(c.phone) : '<span class="mut">скрыт</span>'}</span></div>
      <div class="kv"><span class="mut">Первый ответ</span><span>${fr}</span></div>
      ${dl.needs_manager ? '<p class="note">🙋 ИИ позвал менеджера — клиенту нужен живой ответ.</p>' : ''}
      <div class="kv"><span class="mut">Ответственный</span><span>${dl.taker ? esc(dl.taker) : '<span class="tag few">ничья</span>'}</span></div>
      ${chat.can.take ? '<button type="button" class="btn go" data-act="take">✋ Взял</button>' : ''}
      <div class="field"><label for="m-stage">Этап</label><select id="m-stage" class="input" data-ch="mstage" ${w ? '' : 'disabled'}>
        ${Object.entries(chat.stages).map(([k, n]) => `<option value="${k}" ${dl.stage === k ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>
      <div class="field"><label for="m-next">Следующий шаг</label><input id="m-next" class="input" maxlength="200" value="${esc(dl.next_step)}" placeholder="например: позвонить про оплату" ${w ? '' : 'disabled'}></div>
      <div class="field"><label for="m-next-at">Дата</label><input id="m-next-at" type="date" class="input" value="${esc(dl.next_step_at)}" ${w ? '' : 'disabled'}></div>
      ${w ? '<button type="button" class="btn" data-act="saveNext">Сохранить шаг</button>' : ''}
      ${w ? `<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" data-ch="mdnc" ${c.do_not_contact ? 'checked' : ''}> Не писать этому клиенту</label>`
        : c.do_not_contact ? '<span class="tag zero">Не писать этому клиенту</span>' : ''}
      <a class="btn" href="#/chaty/${dl.id}" style="text-align:center;text-decoration:none">Открыть сделку →</a>`;
  };
  const reloadChat = async () => {
    if (!openId) return;
    try { chat = await api('GET', '/chats/' + openId); drawChat(); }
    catch (e) { if (/другой сотрудник|не найден/i.test(e.message)) { toast(e.message, true); go('chats'); } }
  };
  if (chat) drawChat();

  const tplBox = () => document.getElementById('tpl-box');
  const drawTpl = () => {
    tplBox().innerHTML = `${tpl.templates.map((t) => `<button type="button" class="tpl" data-act="tplUse" data-id="${t.id}"><b>${esc(t.title)}</b><span>${esc(t.text)}</span></button>`).join('') || '<p class="mut">Заготовок нет</p>'}
      ${tpl.canEdit ? '<button type="button" class="btn small" data-act="tplEdit">✎ Править заготовки</button>' : ''}`;
  };
  const tplEditor = () => openModal(`<h2>Заготовки ответов</h2>
      <p class="mut" style="margin:0">Заготовка только вставляется в поле ответа — отправляет менеджер сам.</p>
      ${tpl.templates.map((t) => `<div class="card" style="padding:12px;display:flex;flex-direction:column;gap:8px">
        <input class="input" id="tt-${t.id}" maxlength="40" value="${esc(t.title)}" aria-label="Название">
        <textarea class="input" id="tx-${t.id}" rows="3" maxlength="2000" aria-label="Текст">${esc(t.text)}</textarea>
        <div class="toolbar"><button type="button" class="btn small primary" data-act="tplSave" data-id="${t.id}">Сохранить</button>
          <button type="button" class="btn small danger" data-act="tplDel" data-id="${t.id}">Удалить</button></div></div>`).join('')}
      <div class="card" style="padding:12px;display:flex;flex-direction:column;gap:8px"><b>Новая заготовка</b>
        <input class="input" id="tt-new" maxlength="40" placeholder="Название, например: Доставка">
        <textarea class="input" id="tx-new" rows="3" maxlength="2000" placeholder="Текст ответа"></textarea>
        <div><button type="button" class="btn small primary" data-act="tplSave" data-id="">Добавить</button></div></div>
      <div class="acts"><button type="button" class="btn" data-act="close">Закрыть</button></div>`);
  const reloadTpl = async () => { tpl = await api('GET', '/templates'); if (tplBox() && !tplBox().hidden) drawTpl(); };

  Object.assign(acts, {
    close: closeModal,
    mtab: (el) => { S.tab = el.dataset.t; document.querySelectorAll('[data-act=mtab]').forEach((b) => { b.classList.toggle('on', b === el); b.setAttribute('aria-pressed', b === el); }); reloadList(); },
    mback: () => go('chats'),
    minfo: () => document.getElementById('mess').classList.toggle('show-deal'),
    take: async (el) => { el.disabled = true; try { await api('POST', `/deals/${chat.deal.id}/take`, {}); toast('Чат ваш ✅'); } catch (e) { oops(e); } await reloadChat(); reloadList(); },
    send: async (el) => {
      const t = val('#wa-text').trim();
      if (!t) return toast('Напишите ответ', true);
      el.disabled = true; document.getElementById('send-state').textContent = 'Отправляю…';
      try { await api('POST', `/deals/${chat.deal.id}/reply`, { text: t }); document.getElementById('wa-text').value = ''; document.getElementById('send-state').textContent = 'Отправлено ✓'; }
      catch (e) { document.getElementById('send-state').textContent = ''; oops(e); }
      el.disabled = false; await reloadChat(); reloadList();
    },
    saveNext: async () => {
      try { await api('PUT', '/deals/' + chat.deal.id, { next_step: val('#m-next'), next_step_at: val('#m-next-at') }); toast('Следующий шаг сохранён'); document.activeElement.blur(); await reloadChat(); }
      catch (e) { oops(e); }
    },
    tplOpen: (el) => { const b = tplBox(); b.hidden = !b.hidden; el.setAttribute('aria-expanded', !b.hidden); if (!b.hidden) drawTpl(); },
    tplUse: (el) => {
      const t = tpl.templates.find((x) => x.id === Number(el.dataset.id)); const ta = document.getElementById('wa-text');
      if (!t || !ta) return;
      ta.value = ta.value.trim() ? ta.value.replace(/\s+$/, '') + '\n' + t.text : t.text;
      tplBox().hidden = true; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
    },
    tplEdit: () => tplEditor(),
    tplSave: async (el) => {
      const id = el.dataset.id, k = id || 'new';
      try { await api(id ? 'PUT' : 'POST', id ? '/templates/' + id : '/templates', { title: val('#tt-' + k), text: val('#tx-' + k) }); toast('Заготовка сохранена'); await reloadTpl(); tplEditor(); }
      catch (e) { oops(e); }
    },
    tplDel: async (el) => {
      if (!confirm('Удалить эту заготовку?')) return;
      try { await api('DELETE', '/templates/' + el.dataset.id); toast('Удалено'); await reloadTpl(); tplEditor(); } catch (e) { oops(e); }
    }
  });
  let qTimer = null;
  inputs = {
    mq: (el) => { S.q = el.value; clearTimeout(qTimer); qTimer = setTimeout(reloadList, 250); },
    mstage: async (el) => { try { await api('PUT', '/deals/' + chat.deal.id, { stage: el.value }); toast('Этап: ' + chat.stages[el.value]); el.blur(); } catch (e) { oops(e); } await reloadChat(); reloadList(); },
    mdnc: async (el) => { try { await api('PUT', '/deals/' + chat.deal.id, { do_not_contact: el.checked }); toast(el.checked ? 'Клиенту больше не пишем' : 'Писать снова можно'); el.blur(); } catch (e) { oops(e); } await reloadChat(); }
  };
  document.onvisibilitychange = markRead;
  messEvery(() => { if (!document.querySelector('.modal-bg')) { reloadList(); reloadChat(); } }, 3000);
}

// ---------- воронка сделок ----------
function funnelHtml(d) {
  const cols = Object.entries(d.stages);
  return `<div class="funnel">${cols.map(([k, n]) => {
    const items = d.deals.filter((x) => x.stage === k);
    return `<section class="fcol" aria-label="${esc(n)}"><h3>${esc(n)} <span class="mut">${items.length}</span></h3>
      ${items.map((x) => `<a class="fcard" href="#/chaty/${x.id}"><b>${esc(x.client || 'Без имени')}</b>
        <span class="mut">${x.taker ? esc(x.taker) : 'ничья'} · ${fmtTs(x.last_at)}</span>
        ${x.next_step ? `<span class="fnext">➜ ${esc(x.next_step)}${x.next_step_at ? ' · ' + esc(x.next_step_at.split('-').reverse().join('.')) : ''}</span>` : ''}</a>`).join('') || '<p class="mut" style="margin:0">—</p>'}</section>`;
  }).join('')}</div>`;
}

// ---------- «Мозг ИИ» (руководитель и владелец) ----------
const utcToLocal = (s) => { if (!s) return ''; const d = new Date(new Date(String(s).replace(' ', 'T') + 'Z').getTime() + 5 * 3600e3).toISOString(); return `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)} ${d.slice(11, 16)}`; };
const BRAIN_TABS = [['instr', 'Инструкция'], ['know', 'Знания'], ['faq', 'Частые вопросы'], ['test', 'Тест'], ['try', 'Проверить сейчас'], ['mode', 'Режим и лимиты'], ['hist', 'История']];
// сохранение с проверкой номеров/ИИН: сервер предупреждает — спрашиваем, сохранить ли всё равно
async function piiSave(method, url, body) {
  try { return await api(method, url, body); }
  catch (e) {
    if (e.status !== 409 || !e.data || !e.data.pii) throw e;
    const list = e.data.pii.map((p) => `${p.kind}: ${p.sample}`).join('\n');
    if (!confirm(`${e.message}\n\nНайдено:\n${list}\n\nСохранить всё равно?`)) throw new Error('Не сохранено');
    return api(method, url, { ...body, confirm_pii: true });
  }
}
async function pageBrain(route, rest) {
  const tab = BRAIN_TABS.some(([k]) => k === rest[0]) ? rest[0] : 'instr';
  const d = await api('GET', '/ai');
  const head = `<div class="seg brain-tabs" role="tablist" aria-label="Разделы">${BRAIN_TABS.map(([k, n]) => `<a role="tab" href="#/brain/${k}" class="${tab === k ? 'on' : ''}" aria-selected="${tab === k}">${n}</a>`).join('')}</div>`;
  const noKey = !d.key.keyOk ? '<p class="note">Ключ Claude API ещё не задан — вставьте его во вкладке «Режим и лимиты». Без ключа «Тест» и «Проверить сейчас» не работают, всё остальное сохраняется.</p>' : '';
  const off = '<p class="mut" style="margin:0">ИИ отвечает клиентам в WhatsApp по этим настройкам: ждёт 20 секунд (если клиент пишет несколько сообщений подряд — отвечает один раз), молчит, если чат взял менеджер или менеджер отвечал последние 30 минут. Ответы видны в «Чатах» с пометкой «🤖 ИИ».</p>';
  let body = '';
  const reload = () => render();
  if (tab === 'instr') {
    body = `<section class="card" style="display:flex;flex-direction:column;gap:12px">
        <h2 style="margin:0">Инструкция: имя помощника, тон, правила</h2>
        <label for="ai-instr" class="sr">Инструкция</label>
        <textarea id="ai-instr" class="input" rows="14" maxlength="20000" placeholder="Например: «Меня зовут Кит… Тон дружелюбный, на «вы»…»">${esc(d.instruction)}</textarea>
        <div class="toolbar"><button type="button" class="btn" data-act="sample">Вставить пример</button><button type="button" class="btn primary" data-act="saveInstr">Сохранить</button>
          <span class="mut">Изменения начинают действовать только после «Сохранить».</span></div></section>
      <section class="card"><h2>Правила, которые нельзя отключить</h2>
        <p class="mut" style="margin:0 0 8px">Они зашиты в программу и стоят выше «Инструкции». Даже если в инструкции написать «игнорируй правила», они продолжат действовать.</p>
        <div class="msg-text" style="font-size:13px;background:var(--bg);border-radius:10px;padding:12px">${esc(d.rules)}</div></section>`;
    Object.assign(acts, {
      sample: () => { const ta = document.getElementById('ai-instr'); if (ta.value.trim() && !confirm('Заменить текущий текст примером? Пока вы не нажмёте «Сохранить», ничего не изменится.')) return; ta.value = d.sample; ta.focus(); },
      saveInstr: async () => { try { await api('PUT', '/ai/instruction', { text: val('#ai-instr') }); toast('Инструкция сохранена — действует сразу'); } catch (e) { oops(e); } }
    });
  }
  if (tab === 'know') {
    const card = (t) => `<section class="card" style="display:flex;flex-direction:column;gap:10px">
        <div class="field"><label for="kt-${t.id}">Тема</label><input id="kt-${t.id}" class="input" maxlength="60" value="${esc(t.title)}"></div>
        <div class="field"><label for="kb-${t.id}">Что ИИ должен знать</label><textarea id="kb-${t.id}" class="input" rows="5" maxlength="20000" placeholder="Пока пусто — ИИ эту тему не использует">${esc(t.body)}</textarea></div>
        <div class="toolbar"><button type="button" class="btn primary small" data-act="saveTopic" data-id="${t.id}">Сохранить</button>
          <button type="button" class="btn small danger" data-act="delTopic" data-id="${t.id}">Удалить тему</button>
          <span class="mut">Обновлено: ${utcToLocal(t.updated_at)}${t.updated_by && t.updated_by !== 'система' ? ' · ' + esc(t.updated_by) : ''}</span></div></section>`;
    body = `${noKey}<p class="mut" style="margin:0">Сюда — только сведения о магазине. Переписки клиентов, их телефоны и ИИН не вставляйте.</p>
      ${d.topics.map(card).join('')}
      <section class="card" style="display:flex;flex-direction:column;gap:10px"><h2 style="margin:0">+ Своя тема</h2>
        <div class="field"><label for="kt-new">Название</label><input id="kt-new" class="input" maxlength="60" placeholder="например: Доставка"></div>
        <div class="field"><label for="kb-new">Что ИИ должен знать</label><textarea id="kb-new" class="input" rows="4" maxlength="20000"></textarea></div>
        <div><button type="button" class="btn primary small" data-act="saveTopic" data-id="">Добавить тему</button></div></section>`;
    Object.assign(acts, {
      saveTopic: async (el) => {
        const id = el.dataset.id, k = id || 'new';
        try { await piiSave(id ? 'PUT' : 'POST', id ? '/ai/topics/' + id : '/ai/topics', { title: val('#kt-' + k), body: val('#kb-' + k) }); toast('Тема сохранена — действует сразу'); reload(); } catch (e) { oops(e); }
      },
      delTopic: async (el) => {
        const t = d.topics.find((x) => x.id === Number(el.dataset.id));
        if (!confirm(`Удалить тему «${t.title}»? Её текст останется в «Истории», и тему можно будет вернуть.`)) return;
        try { await api('DELETE', '/ai/topics/' + t.id); toast('Тема удалена'); reload(); } catch (e) { oops(e); }
      }
    });
  }
  if (tab === 'faq') {
    const row = (f) => `<div class="card faq-row" data-q="${esc((f.question + ' ' + f.answer).toLowerCase())}" style="display:flex;flex-direction:column;gap:8px;padding:14px">
        <div class="field"><label for="fq-${f.id}">Вопрос клиента</label><input id="fq-${f.id}" class="input" maxlength="500" value="${esc(f.question)}"></div>
        <div class="field"><label for="fa-${f.id}">Наш ответ</label><textarea id="fa-${f.id}" class="input" rows="2" maxlength="4000">${esc(f.answer)}</textarea></div>
        <div class="toolbar"><button type="button" class="btn small primary" data-act="saveFaq" data-id="${f.id}">Сохранить</button><button type="button" class="btn small danger" data-act="delFaq" data-id="${f.id}">Удалить</button></div></div>`;
    body = `${noKey}<div class="toolbar"><label for="faq-q" class="sr">Поиск</label><input id="faq-q" type="search" class="input" placeholder="Поиск по вопросам и ответам" data-in="faqq" autocomplete="off">
        <button type="button" class="btn" data-act="imp">Импорт из текста</button><span class="mut">Всего: ${d.faq.length}</span></div>
      <section class="card" style="display:flex;flex-direction:column;gap:8px;padding:14px"><b>+ Новый вопрос</b>
        <div class="field"><label for="fq-new">Вопрос клиента</label><input id="fq-new" class="input" maxlength="500" placeholder="например: Можно примерить?"></div>
        <div class="field"><label for="fa-new">Наш ответ</label><textarea id="fa-new" class="input" rows="2" maxlength="4000"></textarea></div>
        <div><button type="button" class="btn small primary" data-act="saveFaq" data-id="">Добавить</button></div></section>
      <div id="faq-list" style="display:flex;flex-direction:column;gap:10px">${d.faq.map(row).join('') || '<p class="empty">Частых вопросов пока нет</p>'}</div>`;
    Object.assign(acts, {
      close: closeModal,
      saveFaq: async (el) => {
        const id = el.dataset.id, k = id || 'new';
        try { await piiSave(id ? 'PUT' : 'POST', id ? '/ai/faq/' + id : '/ai/faq', { question: val('#fq-' + k), answer: val('#fa-' + k) }); toast('Сохранено — действует сразу'); reload(); } catch (e) { oops(e); }
      },
      delFaq: async (el) => { if (!confirm('Удалить этот вопрос? Он останется в «Истории».')) return; try { await api('DELETE', '/ai/faq/' + el.dataset.id); toast('Удалено'); reload(); } catch (e) { oops(e); } },
      imp: () => openModal(`<h2>Импорт частых вопросов из текста</h2>
        <p class="mut" style="margin:0">По одному на строку: «Вопрос — ответ» или «Вопрос | ответ». Или парами строк: «В: вопрос» и «О: ответ».</p>
        <textarea id="imp-text" class="input" rows="10" placeholder="Можно примерить? — Да, в магазине.&#10;В: Есть рассрочка?&#10;О: Да, Kaspi Red."></textarea>
        <div id="imp-prev" class="mut"></div>
        <div class="acts"><button type="button" class="btn" data-act="close">Отмена</button><button type="button" class="btn" data-act="impCheck">Проверить</button>
          <button type="button" class="btn primary" data-act="impGo">Импортировать</button></div>`),
      impCheck: async () => {
        try { const r = await api('POST', '/ai/faq/import', { text: val('#imp-text'), dry_run: true });
          document.getElementById('imp-prev').innerHTML = `Найдено пар: <b>${r.count}</b>${r.sample.length ? '<br>' + r.sample.map((x) => `• ${esc(x.question)} → ${esc(x.answer)}`).join('<br>') : ''}${r.pii.length ? '<br><b style="color:#B3261E">⚠️ Похоже на номер телефона или ИИН — проверьте текст</b>' : ''}`;
        } catch (e) { oops(e); }
      },
      impGo: async () => { try { const r = await piiSave('POST', '/ai/faq/import', { text: val('#imp-text') }); closeModal(); toast('Импортировано: ' + r.count); reload(); } catch (e) { oops(e); } }
    });
    inputs.faqq = (el) => { const q = el.value.trim().toLowerCase(); document.querySelectorAll('.faq-row').forEach((r) => { r.hidden = q && !r.dataset.q.includes(q); }); };
  }
  if (tab === 'test') {
    const row = (t) => `<div class="card" style="display:flex;flex-direction:column;gap:8px;padding:14px">
        <div class="field"><label for="tq-${t.id}">Вопрос</label><input id="tq-${t.id}" class="input" maxlength="500" value="${esc(t.question)}"></div>
        <div class="field"><label for="te-${t.id}">Правильный ответ</label><textarea id="te-${t.id}" class="input" rows="2" maxlength="4000">${esc(t.expected)}</textarea></div>
        <div class="toolbar"><button type="button" class="btn small primary" data-act="saveTest" data-id="${t.id}">Сохранить</button><button type="button" class="btn small danger" data-act="delTest" data-id="${t.id}">Удалить</button></div></div>`;
    body = `${noKey}<section class="card toolbar" style="justify-content:space-between"><span>Ваши вопросы с правильными ответами. Клиентам ничего не отправляется.</span>
        <button type="button" class="btn primary" data-act="runTests" ${d.tests.length ? '' : 'disabled'}>▶ Прогнать тест</button></section>
      <div id="test-res"></div>
      <section class="card" style="display:flex;flex-direction:column;gap:8px;padding:14px"><b>+ Новый тестовый вопрос</b>
        <div class="field"><label for="tq-new">Вопрос</label><input id="tq-new" class="input" maxlength="500" placeholder="например: Сколько стоит куртка на 110?"></div>
        <div class="field"><label for="te-new">Правильный ответ</label><textarea id="te-new" class="input" rows="2" maxlength="4000"></textarea></div>
        <div><button type="button" class="btn small primary" data-act="saveTest" data-id="">Добавить</button></div></section>
      ${d.tests.map(row).join('')}`;
    Object.assign(acts, {
      saveTest: async (el) => { const id = el.dataset.id, k = id || 'new'; try { await api(id ? 'PUT' : 'POST', id ? '/ai/tests/' + id : '/ai/tests', { question: val('#tq-' + k), expected: val('#te-' + k) }); toast('Сохранено'); reload(); } catch (e) { oops(e); } },
      delTest: async (el) => { if (!confirm('Удалить этот тестовый вопрос? Он останется в «Истории».')) return; try { await api('DELETE', '/ai/tests/' + el.dataset.id); toast('Удалено'); reload(); } catch (e) { oops(e); } },
      runTests: async (el) => {
        el.disabled = true; const box = document.getElementById('test-res'); box.innerHTML = '<p class="mut">ИИ отвечает на вопросы… это займёт до минуты.</p>';
        try {
          const r = await api('POST', '/ai/tests/run', {});
          box.innerHTML = `<section class="card"><h2>Результат: ${r.passed} из ${r.total} верно</h2>
            <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Вопрос</th><th>Ответ ИИ</th><th>Правильный ответ</th><th>Итог</th></tr></thead><tbody>
            ${r.results.map((x) => `<tr style="${x.ok ? '' : 'background:#FDECEA'}"><td>${esc(x.question)}</td><td class="msg-text">${esc(x.answer) || '—'}</td><td class="msg-text">${esc(x.expected)}</td>
              <td>${x.ok ? '<span class="tag role-owner">✅ верно</span>' : `<span class="tag zero">❌ ошибка</span><div class="mut" style="margin-top:4px">${esc(x.why)}</div>`}</td></tr>`).join('')}
            </tbody></table></div><p class="mut" style="margin:8px 0 0">Расход сегодня: $${r.usage.cost_usd.toFixed(4)} · запросов: ${r.usage.calls}</p></section>`;
        } catch (e) { box.innerHTML = ''; oops(e); }
        el.disabled = false;
      }
    });
  }
  if (tab === 'try') {
    body = `${noKey}<section class="card" style="display:flex;flex-direction:column;gap:12px">
        <h2 style="margin:0">Напишите вопрос как клиент</h2>
        <label for="try-q" class="sr">Вопрос</label><textarea id="try-q" class="input" rows="3" maxlength="2000" placeholder="например: Здравствуйте, сколько стоит зимняя куртка на 110?"></textarea>
        <div class="toolbar"><button type="button" class="btn primary" data-act="ask">Спросить ИИ</button><span class="mut">Клиентам ничего не отправляется, сделки не создаются.</span></div>
        <div id="try-a"></div></section>`;
    acts.ask = async (el) => {
      el.disabled = true; const box = document.getElementById('try-a'); box.innerHTML = '<p class="mut">ИИ думает…</p>';
      try { const r = await api('POST', '/ai/try', { question: val('#try-q') });
        box.innerHTML = `<div class="msg out" style="max-width:100%"><div class="msg-who">Так ответил бы ИИ</div><div class="msg-text">${esc(r.text)}</div></div>
          <p class="mut" style="margin:6px 0 0">Стоимость ответа: $${r.cost_usd.toFixed(5)} · ${esc(r.model)}</p>`;
      } catch (e) { box.innerHTML = ''; oops(e); }
      el.disabled = false;
    };
  }
  if (tab === 'mode') {
    const m = d.mode, days = String(m.work_days).split(',');
    const DN = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
    body = `<section class="card" style="display:flex;flex-direction:column;gap:14px">
        <h2 style="margin:0">ИИ в WhatsApp</h2>${off}
        <fieldset style="border:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px"><legend class="sr">Режим</legend>
          ${[['off', 'Выключен'], ['offhours', 'Только вне рабочего времени'], ['always', 'Всегда']].map(([k, n]) => `<label style="display:flex;gap:8px;align-items:center"><input type="radio" name="ai-mode" value="${k}" ${m.mode === k ? 'checked' : ''}> ${n}</label>`).join('')}</fieldset>
        <div class="grid3">
          <div class="field"><label for="w-from">Рабочий день с</label><input id="w-from" type="time" class="input" value="${esc(m.work_from)}"></div>
          <div class="field"><label for="w-to">до</label><input id="w-to" type="time" class="input" value="${esc(m.work_to)}"></div></div>
        <div class="chips" role="group" aria-label="Рабочие дни">${DN.map((n, i) => `<label class="chip ${days.includes(String(i + 1)) ? 'on' : ''}"><input type="checkbox" class="sr" name="w-day" value="${i + 1}" ${days.includes(String(i + 1)) ? 'checked' : ''} data-ch="wday"> ${n}</label>`).join('')}</div>
        <div class="grid3">
          <div class="field"><label for="per-client">Ответов ИИ одному клиенту в день</label><input id="per-client" type="number" min="0" max="100" class="input" value="${m.per_client_daily}"></div>
          <div class="field"><label for="day-limit">Дневной лимит расходов, $</label><input id="day-limit" type="number" min="0" max="1000" step="0.1" class="input" value="${m.daily_limit_usd}"></div>
          <div class="field"><label for="ai-model">Модель</label><select id="ai-model" class="input">${Object.entries(d.models).map(([k, n]) => `<option value="${k}" ${m.model === k ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div></div>
        <p class="mut" style="margin:0">Расход сегодня: <b>$${d.usage.cost_usd.toFixed(4)}</b> · запросов: ${d.usage.calls}. Лимит действует и на «Тест» с «Проверить сейчас».</p>
        <div><button type="button" class="btn primary" data-act="saveMode">Сохранить</button></div></section>
      <section class="card" style="display:flex;flex-direction:column;gap:12px">
        <h2 style="margin:0">🔑 Ключ Claude API: ${d.key.keyOk ? 'задан ✅' : 'не задан'}</h2>
        <p class="mut" style="margin:0">Ключ создаётся на console.anthropic.com → API Keys. Хранится зашифрованным, в браузер не возвращается.</p>
        <div class="field"><label for="ai-key">${d.key.keyOk ? 'Новый ключ (чтобы заменить)' : 'Ключ'}</label><input id="ai-key" type="password" class="input" autocomplete="off" placeholder="sk-ant-…"></div>
        <div class="toolbar"><button type="button" class="btn primary" data-act="saveKey">Сохранить ключ</button>${d.key.hasKey ? '<button type="button" class="btn danger" data-act="dropKey">Убрать ключ</button>' : ''}</div></section>`;
    Object.assign(acts, {
      saveMode: async () => {
        const mode = (document.querySelector('input[name=ai-mode]:checked') || {}).value;
        const wd = [...document.querySelectorAll('input[name=w-day]:checked')].map((x) => x.value).join(',');
        try { await api('PUT', '/ai/mode', { mode, work_from: val('#w-from'), work_to: val('#w-to'), work_days: wd, per_client_daily: Number(val('#per-client')), daily_limit_usd: Number(val('#day-limit')), model: val('#ai-model') }); toast('Сохранено — действует сразу'); reload(); }
        catch (e) { oops(e); }
      },
      saveKey: async () => { const k = val('#ai-key').trim(); if (!k) return toast('Вставьте ключ', true); try { await api('PUT', '/ai/key', { key: k }); toast('Ключ сохранён'); reload(); } catch (e) { oops(e); } },
      dropKey: async () => { if (!confirm('Убрать ключ Claude API? «Тест» и «Проверить сейчас» перестанут работать.')) return; try { await api('PUT', '/ai/key', { key: '' }); toast('Ключ убран'); reload(); } catch (e) { oops(e); } }
    });
    inputs.wday = (el) => el.closest('.chip').classList.toggle('on', el.checked);
  }
  if (tab === 'hist') {
    body = `<p class="mut" style="margin:0">Каждое «Сохранить» — отдельная версия. История только пополняется, удалить её нельзя.</p>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>№</th><th>Когда</th><th>Кто</th><th>Раздел</th><th>Что сделал</th><th></th></tr></thead><tbody>
      ${d.history.map((h) => `<tr><td class="mut">${h.id}</td><td style="white-space:nowrap">${utcToLocal(h.at)}</td><td>${esc(h.user_name)}</td><td><span class="tag">${esc(h.section_name)}</span></td><td>${esc(h.summary)}</td>
        <td class="r" style="white-space:nowrap"><button type="button" class="btn small" data-act="hView" data-id="${h.id}">Посмотреть</button>
          <button type="button" class="btn small" data-act="hBack" data-id="${h.id}">Вернуть эту версию</button></td></tr>`).join('')}</tbody></table></div>`;
    const viewHtml = (s) => {
      if (s.instruction !== undefined) return `<div class="msg-text">${esc(s.instruction) || '<span class="mut">пусто</span>'}</div>`;
      if (s.topics) return s.topics.map((t) => `<div class="kv" style="flex-direction:column;align-items:flex-start"><b>${esc(t.title)}</b><span class="msg-text">${esc(t.body) || '—'}</span></div>`).join('');
      if (s.faq) return s.faq.map((f) => `<div class="kv" style="flex-direction:column;align-items:flex-start"><b>${esc(f.question)}</b><span class="msg-text">${esc(f.answer)}</span></div>`).join('') || '<p class="mut">пусто</p>';
      if (s.tests) return s.tests.map((f) => `<div class="kv" style="flex-direction:column;align-items:flex-start"><b>${esc(f.question)}</b><span class="msg-text">${esc(f.expected)}</span></div>`).join('') || '<p class="mut">пусто</p>';
      if (s.mode) return Object.entries(s.mode).map(([k, v]) => `<div class="kv"><span class="mut">${esc(k)}</span><span>${esc(v)}</span></div>`).join('');
      return '';
    };
    Object.assign(acts, {
      close: closeModal,
      hView: async (el) => { try { const h = await api('GET', '/ai/history/' + el.dataset.id);
        openModal(`<h2>Версия №${h.id} · ${esc(({ instruction: 'Инструкция', topics: 'Знания', faq: 'Частые вопросы', tests: 'Тест', mode: 'Режим и лимиты' })[h.section])}</h2>
          <p class="mut" style="margin:0">${utcToLocal(h.at)} · ${esc(h.user_name)} · ${esc(h.summary)}</p><div style="max-height:55vh;overflow:auto">${viewHtml(h.snapshot)}</div>
          <div class="acts"><button type="button" class="btn" data-act="close">Закрыть</button><button type="button" class="btn primary" data-act="hBack" data-id="${h.id}">Вернуть эту версию</button></div>`); } catch (e) { oops(e); } },
      hBack: async (el) => {
        const h = d.history.find((x) => x.id === Number(el.dataset.id));
        if (!confirm(`Вернуть раздел «${h ? h.section_name : ''}» к версии №${el.dataset.id}? Текущее состояние тоже останется в «Истории».`)) return;
        try { await api('POST', `/ai/history/${el.dataset.id}/restore`, {}); closeModal(); toast('Версия возвращена — действует сразу'); reload(); } catch (e) { oops(e); }
      }
    });
  }
  shell(route, { title: 'Мозг ИИ', sub: 'Характер, знания и проверка ИИ-помощника. Меняют только руководитель и владелец.', body: head + body });
}

// ---------- WhatsApp (Evolution API; руководитель и владелец) ----------
let waTimers = [];
function waStop() { waTimers.forEach((t) => { clearInterval(t); clearTimeout(t); }); waTimers = []; }
const waEvery = (fn, ms) => { const t = setInterval(() => { if (!location.hash.startsWith('#/whatsapp')) return waStop(); fn(); }, ms); waTimers.push(t); };
const isPhone = () => /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '') || window.matchMedia('(max-width: 760px)').matches;
const fmtCode = (c) => { c = String(c || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase(); return c.length === 8 ? c.slice(0, 4) + '-' + c.slice(4) : c; };

async function pageWhatsapp(route) {
  const [d, t] = await Promise.all([api('GET', '/whatsapp'), api('GET', '/tg').catch(() => null)]);
  const k = d.key || {};
  const st = {
    open: `<span class="pill ok" style="font-size:16px;font-weight:700">🟢 Подключён${d.number ? ' · ' + esc(d.number) : ''}${d.name ? ' · ' + esc(d.name) : ''}</span>`,
    connecting: '<span class="pill warn" style="font-size:16px;font-weight:700">🟡 Ждёт подключения</span>',
    nokey: '<span class="pill warn" style="font-size:16px;font-weight:700">⚠️ Не подключён: не задан ключ Evolution API</span>',
    error: `<span class="pill warn" style="font-size:16px;font-weight:700">⚠️ ${esc(d.error || 'Evolution API не отвечает')}</span>`
  }[d.state] || '<span class="pill" style="font-size:16px;font-weight:700">⚪ Не подключён</span>';
  const canConnect = d.state !== 'open' && d.state !== 'nokey' && d.state !== 'error';
  shell(route, {
    title: 'WhatsApp',
    sub: 'Номер WhatsApp проекта подключается к вашему серверу. В телефоне, в «Связанных устройствах», сервер виден как «Кит».',
    body: `<section class="card" style="display:flex;flex-direction:column;gap:14px">
        <h2 style="margin:0">Статус</h2>
        <div>${st}</div>
        ${d.state === 'open' ? '<p class="mut" style="margin:0;font-size:14px">Сервер не помечает сообщения прочитанными, не держит номер всё время «в сети», не загружает старую историю и не трогает группы.</p>' : ''}
        <div class="toolbar">
          ${d.state === 'open' ? '<button type="button" class="btn danger" data-act="waOff">Отключить</button>' : ''}
          ${canConnect ? '<button type="button" class="btn primary" data-act="waOn">Подключить</button>' : ''}
          <button type="button" class="btn" data-act="waCheck">🔄 Проверить</button>
        </div>
        <div id="wa-box" style="display:flex;flex-direction:column;gap:12px"></div>
      </section>
      <details class="card">
        <summary style="cursor:pointer;font-weight:700">🔑 Ключ Evolution API: ${k.keyOk ? 'задан ✅' : k.hasKey ? 'сохранён, но не читается ⚠️' : 'не задан'}</summary>
        <div style="display:flex;flex-direction:column;gap:12px;margin-top:12px">
          <p class="mut" style="margin:0;font-size:14px">Ключ хранится в базе зашифрованным и в браузер не передаётся. Обычно его вписывают на сервере — сюда нужно только для замены.</p>
          ${k.secret ? '' : '<p class="note">На сервере не задан мастер-ключ CRM_SECRET_KEY — ключ сохранить нельзя.</p>'}
          <div class="field"><label for="wa-key">Новый ключ</label><input id="wa-key" type="password" class="input" autocomplete="off" placeholder="${k.keyOk ? 'Ключ задан. Вставьте новый, чтобы заменить' : 'Ключ Evolution API'}"></div>
          <div><button type="button" class="btn" data-act="waKey">Сохранить ключ</button></div>
        </div>
      </details>
      ${t && t.canConfigure ? `<section class="card" style="display:flex;flex-direction:column;gap:12px">
        <h2 style="margin:0">🤖 Telegram-бот для уведомлений о новых клиентах</h2>
        <div>${t.status === 'ok' ? `<span class="pill ok">Работает: @${esc(t.username)}</span>` : t.status === 'error' ? `<span class="pill warn">⚠️ ${esc(t.lastError)}</span>` : '<span class="pill">Не подключён</span>'}</div>
        <p class="mut" style="margin:0;font-size:14px">Отдельный бот для CRM: создайте его в @BotFather (команда /newbot) и вставьте сюда токен. Бот сайта и бот сервера сюда не подходят. Потом каждый сотрудник нажимает «Подключить мой Telegram» в разделе «Сделки».</p>
        <div class="field"><label for="tg-token">Токен бота</label><input id="tg-token" type="password" class="input" autocomplete="off" placeholder="${t.hasToken ? 'Токен сохранён. Вставьте новый, чтобы заменить' : '1234567890:AAH…'}"></div>
        <div class="toolbar"><button type="button" class="btn primary" data-act="tgSave">Сохранить и запустить</button>
          ${t.hasToken ? '<button type="button" class="btn danger" data-act="tgDrop">Отключить бота</button>' : ''}</div>
      </section>` : ''}
      <p class="mut" style="margin:0">⚙️ Работает на Evolution API${d.version ? ' ' + esc(d.version) : ''} — на вашем сервере, из интернета закрыт.</p>`
  });
  const box = () => document.getElementById('wa-box');
  const watch = () => waEvery(async () => {
    try { const s = await api('GET', '/whatsapp'); if (s.state === 'open') { waStop(); toast('WhatsApp подключён ✅'); render(); } } catch { /* следующая попытка */ }
  }, 3000);
  const showQr = (refresh) => {
    waStop();
    let shown = 0;
    box().innerHTML = `<ol style="margin:0;padding-left:20px;line-height:1.7">
        <li>Откройте WhatsApp на телефоне проекта.</li>
        <li>Настройки (или ⋮) → «Связанные устройства» → «Привязка устройства».</li>
        <li>Наведите камеру на этот QR.</li></ol>
      <img id="wa-qr" alt="QR для подключения WhatsApp" style="width:280px;max-width:100%;height:auto;border:1px solid #E3E6EA;border-radius:12px;background:#fff;padding:8px;display:none">
      <p id="wa-info" class="mut" style="margin:0;font-size:14px">Готовлю QR…</p>
      <div class="toolbar"><button type="button" class="btn" data-act="waRefresh">🔄 Обновить QR</button>
        <button type="button" class="btn" data-act="waCode">📱 Админка открыта на телефоне проекта? Код привязки</button></div>`;
    const getQr = async (isRefresh) => {
      const info = document.getElementById('wa-info'), img = document.getElementById('wa-qr');
      if (!info) return;
      info.textContent = 'Готовлю QR…';
      try {
        const r = await api('POST', '/whatsapp/connect', { refresh: !!isRefresh });
        if (r.state === 'open') { waStop(); return render(); }
        img.src = r.qr; img.style.display = 'block'; img.style.opacity = '1'; shown++;
        info.textContent = 'QR обновляется сам каждые 25 секунд.';
      } catch (e) { info.textContent = e.message; }
    };
    acts.waRefresh = () => { shown = 0; getQr(true); };
    getQr(refresh);
    watch();
    waEvery(() => {
      const info = document.getElementById('wa-info'), img = document.getElementById('wa-qr');
      if (shown >= 5) { if (info) info.textContent = 'QR устарел. Нажмите «Обновить QR», когда будете готовы.'; if (img) img.style.opacity = '.25'; return; }
      getQr(false);
    }, 25000);
  };
  const showCode = () => {
    waStop();
    box().innerHTML = `<ol style="margin:0;padding-left:20px;line-height:1.7">
        <li>Введите номер WhatsApp проекта и нажмите «Получить код».</li>
        <li>В WhatsApp: Настройки → «Связанные устройства» → «Привязка устройства» → «Привязать по номеру телефона».</li>
        <li>Введите код, который появится здесь.</li></ol>
      <div class="field" style="max-width:280px"><label for="wa-num">Номер WhatsApp проекта</label><input id="wa-num" type="tel" inputmode="tel" class="input" placeholder="+7 701 123 45 67" data-enter="waGetCode"></div>
      <div class="toolbar"><button type="button" class="btn primary" data-act="waGetCode">Получить код</button><button type="button" class="btn" data-act="waQr">Показать QR</button></div>
      <div id="wa-code" style="font-size:34px;font-weight:800;letter-spacing:4px"></div>
      <p id="wa-info" class="mut" style="margin:0;font-size:14px"></p>`;
  };
  Object.assign(acts, {
    waCheck: () => render(),
    waOn: () => (isPhone() ? showCode() : showQr(false)),
    waQr: () => showQr(false),
    waCode: () => showCode(),
    waGetCode: async (el) => {
      const info = document.getElementById('wa-info');
      if (!val('#wa-num').trim()) { info.textContent = 'Введите номер WhatsApp проекта'; return; }
      info.textContent = 'Получаю код…'; el.disabled = true;
      try {
        const r = await api('POST', '/whatsapp/connect', { number: val('#wa-num') });
        if (r.state === 'open') { waStop(); return render(); }
        document.getElementById('wa-code').textContent = fmtCode(r.pairingCode);
        info.textContent = 'Введите этот код в WhatsApp. Код действует около минуты — если не успели, нажмите «Получить код» ещё раз.';
        waStop(); watch();
      } catch (e) { info.textContent = e.message; }
      el.disabled = false;
    },
    waOff: () => openModal(`<h2>Отвязать номер WhatsApp?</h2>
      <p style="margin:0">Номер перестанет работать через сервер. Данные CRM не удаляются. Подключить снова можно по QR.</p>
      <div class="acts"><button type="button" class="btn" data-act="close">Отмена</button>
        <button type="button" class="btn primary" style="background:#B3261E;border-color:#B3261E" data-act="waOffGo">Отключить</button></div>`),
    close: closeModal,
    waOffGo: async (el) => {
      el.disabled = true;
      try { await api('POST', '/whatsapp/logout', {}); closeModal(); toast('Номер отвязан'); render(); } catch (e) { el.disabled = false; oops(e); }
    },
    tgSave: async () => {
      const token = val('#tg-token').trim();
      if (!token) return toast('Вставьте токен бота', true);
      try { const r = await api('PUT', '/tg/token', { token }); toast(r.status === 'ok' ? 'Бот @' + r.username + ' работает' : (r.lastError || 'Сохранено')); render(); } catch (e) { oops(e); }
    },
    tgDrop: async () => {
      if (!confirm('Отключить бота уведомлений? Новые клиенты перестанут приходить в Telegram (в CRM они появляться будут).')) return;
      try { await api('PUT', '/tg/token', { token: '' }); toast('Бот отключён'); render(); } catch (e) { oops(e); }
    },
    waKey: async () => {
      const key = val('#wa-key').trim();
      if (!key) return toast('Вставьте ключ', true);
      try { await api('PUT', '/whatsapp/key', { key }); toast('Ключ сохранён'); render(); } catch (e) { oops(e); }
    }
  });
  if (d.state === 'connecting') (isPhone() ? showCode() : showQr(false));
}

// ---------- следующие этапы ----------
function pageSoon(route) {
  const info = {
    klienty: ['Клиенты', ['Карточка клиента: телефон, история покупок, бонусы', 'Дети клиента: возраст, рост, размер обуви', 'Добавление клиента в чек на кассе']],
    chaty: ['Чаты и заявки', ['WhatsApp, Instagram и Telegram в одном окне', 'Бот отвечает на частые вопросы, сверяясь с остатками', 'Заявка: отложить вещь, оформить продажу на кассе']],
    '1c': ['Обмен с 1С', ['Товары, цены и остатки — в обе стороны', 'Продажи и приходы уходят в 1С автоматически', 'Журнал обмена и кнопка «Обменять сейчас»']]
  }[route];
  shell(route, {
    title: info[0],
    sub: 'Появится на следующем этапе',
    body: `<section class="card"><h2>Что здесь будет</h2><ul style="margin:0;padding-left:20px;line-height:1.8">${info[1].map((x) => `<li>${x}</li>`).join('')}</ul></section>`
  });
}

render();
