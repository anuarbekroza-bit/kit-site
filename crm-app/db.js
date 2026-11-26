'use strict';
// База данных CRM «Кит»: встроенный SQLite из Node.js, без внешних пакетов.
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const DATA_DIR = process.env.CRM_DATA || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, 'crm.db');

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

const MIGRATIONS = [
  // 1 — первый этап: сотрудники, товары, склад, продажи, приходы
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('seller','manager','owner','dev')),
    login TEXT UNIQUE,
    pass_hash TEXT,
    pin_hash TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at TEXT NOT NULL
  );
  CREATE TABLE invites (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE categories (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE products (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    sku TEXT,
    color TEXT,
    category_id INTEGER REFERENCES categories(id),
    price INTEGER NOT NULL DEFAULT 0,
    cost INTEGER NOT NULL DEFAULT 0,
    low_stock INTEGER NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE variants (
    id INTEGER PRIMARY KEY,
    product_id INTEGER NOT NULL REFERENCES products(id),
    size TEXT NOT NULL,
    stock INTEGER NOT NULL DEFAULT 0,
    barcode TEXT,
    sort INTEGER NOT NULL DEFAULT 0,
    UNIQUE (product_id, size)
  );
  CREATE TABLE sales (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    subtotal INTEGER NOT NULL,
    discount INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL,
    payment TEXT NOT NULL CHECK (payment IN ('kaspi','card','cash')),
    status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('done','refunded')),
    refunded_at TEXT,
    refunded_by INTEGER REFERENCES users(id)
  );
  CREATE TABLE sale_items (
    id INTEGER PRIMARY KEY,
    sale_id INTEGER NOT NULL REFERENCES sales(id),
    variant_id INTEGER NOT NULL REFERENCES variants(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    name TEXT NOT NULL,
    size TEXT NOT NULL,
    qty INTEGER NOT NULL,
    price INTEGER NOT NULL,
    cost INTEGER NOT NULL
  );
  CREATE TABLE suppliers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE
  );
  CREATE TABLE receipts (
    id INTEGER PRIMARY KEY,
    supplier_id INTEGER REFERENCES suppliers(id),
    doc_number TEXT,
    doc_date TEXT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    total_cost INTEGER NOT NULL,
    qty INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE receipt_items (
    id INTEGER PRIMARY KEY,
    receipt_id INTEGER NOT NULL REFERENCES receipts(id),
    variant_id INTEGER NOT NULL REFERENCES variants(id),
    qty INTEGER NOT NULL,
    cost INTEGER NOT NULL
  );
  CREATE TABLE stock_moves (
    id INTEGER PRIMARY KEY,
    variant_id INTEGER NOT NULL REFERENCES variants(id),
    delta INTEGER NOT NULL,
    reason TEXT NOT NULL,
    ref_id INTEGER,
    user_id INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_sales_created ON sales(created_at);
  CREATE INDEX idx_sale_items_sale ON sale_items(sale_id);
  CREATE INDEX idx_variants_product ON variants(product_id);
  CREATE INDEX idx_moves_variant ON stock_moves(variant_id);
  `,
  // 2 — WhatsApp: клиенты, сделки, переписка, уведомления в Telegram
  `
  CREATE TABLE clients (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    phone TEXT UNIQUE,               -- только настоящий номер, формат +7…
    wa_lid TEXT UNIQUE,              -- WhatsApp-ID вида …@lid (не телефон)
    wa_jid TEXT,                     -- куда отвечать: чат, из которого клиент писал
    do_not_contact INTEGER NOT NULL DEFAULT 0,
    review_note TEXT,                -- спорное объединение — пометка руководителю
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE deals (
    id INTEGER PRIMARY KEY,
    client_id INTEGER NOT NULL REFERENCES clients(id),
    stage TEXT NOT NULL DEFAULT 'new' CHECK (stage IN ('new','work','pay','won','lost')),
    source TEXT NOT NULL DEFAULT 'whatsapp',
    is_open INTEGER NOT NULL DEFAULT 1,
    assigned_to INTEGER REFERENCES users(id),
    taken_at TEXT,
    first_in_at INTEGER,             -- unix-время первого сообщения клиента в сделке
    first_reply_at INTEGER,          -- первого нашего ответа
    last_at INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX deals_one_open ON deals(client_id) WHERE is_open = 1;
  CREATE INDEX idx_deals_assigned ON deals(assigned_to, is_open);
  CREATE TABLE wa_messages (
    id INTEGER PRIMARY KEY,
    wa_id TEXT UNIQUE,               -- id сообщения в WhatsApp: одно сообщение — одна запись
    client_id INTEGER NOT NULL REFERENCES clients(id),
    deal_id INTEGER REFERENCES deals(id),
    direction TEXT NOT NULL CHECK (direction IN ('in','out')),
    source TEXT NOT NULL CHECK (source IN ('client','crm','phone')),
    author_id INTEGER REFERENCES users(id),
    kind TEXT NOT NULL DEFAULT 'text',
    text TEXT,
    media_path TEXT, media_mime TEXT, media_size INTEGER, media_seconds INTEGER,
    media_status TEXT NOT NULL DEFAULT 'none' CHECK (media_status IN ('none','pending','ok','failed','too_big')),
    status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','failed')),
    error TEXT,
    ts INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_wa_client ON wa_messages(client_id, ts);
  CREATE INDEX idx_wa_media ON wa_messages(media_status);
  CREATE TABLE tg_links (
    chat_id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    tg_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE tg_codes (
    hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires INTEGER NOT NULL
  );
  CREATE TABLE tg_sent (
    deal_id INTEGER NOT NULL REFERENCES deals(id),
    chat_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    PRIMARY KEY (deal_id, chat_id)
  );
  `,
  // 3 — «Чаты»: прочитанность для сотрудников (только внутри CRM), следующий шаг сделки, заготовки ответов
  `
  CREATE TABLE chat_reads (
    user_id INTEGER NOT NULL REFERENCES users(id),
    client_id INTEGER NOT NULL REFERENCES clients(id),
    last_read_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, client_id)
  );
  ALTER TABLE deals ADD COLUMN next_step TEXT;
  ALTER TABLE deals ADD COLUMN next_step_at TEXT;
  CREATE TABLE reply_templates (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  INSERT INTO reply_templates (title, text, sort) VALUES
    ('Цены', 'Здравствуйте! Цены на товар: [впишите цены]. Подскажите, пожалуйста, рост ребёнка — подберём размер.', 1),
    ('Адрес', 'Наш магазин: [впишите адрес], г. Астана. Работаем [впишите часы]. Будем рады видеть вас!', 2),
    ('Реквизиты', 'Реквизиты для оплаты: [впишите реквизиты]. После оплаты пришлите, пожалуйста, чек сюда.', 3),
    ('Перезвоню', 'Спасибо за сообщение! Я уточню и перезвоню вам в ближайшее время.', 4);
  `,
  // 4 — «Мозг ИИ»: инструкция, знания, частые вопросы, тест, режим и лимиты, история версий (только добавление)
  `
  CREATE TABLE ai_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE ai_topics (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE ai_faq (
    id INTEGER PRIMARY KEY, question TEXT NOT NULL, answer TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE ai_tests (
    id INTEGER PRIMARY KEY, question TEXT NOT NULL, expected TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE ai_history (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    user_name TEXT NOT NULL,
    section TEXT NOT NULL,
    summary TEXT NOT NULL,
    snapshot TEXT NOT NULL
  );
  CREATE TRIGGER ai_history_no_delete BEFORE DELETE ON ai_history BEGIN SELECT RAISE(ABORT, 'История изменений не удаляется'); END;
  CREATE TRIGGER ai_history_no_update BEFORE UPDATE ON ai_history BEGIN SELECT RAISE(ABORT, 'История изменений не меняется'); END;
  CREATE TABLE ai_usage (
    day TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0
  );
  INSERT INTO ai_topics (title, sort, updated_by) VALUES
    ('Услуги', 1, 'система'), ('Цены', 2, 'система'), ('Сроки и условия', 3, 'система'),
    ('Адрес и часы', 4, 'система'), ('Чего мы не делаем', 5, 'система'), ('Когда звать менеджера', 6, 'система');
  `,
  // 5 — ИИ-ответчик в WhatsApp: пометка ответов ИИ и «нужен менеджер»
  `
  ALTER TABLE wa_messages ADD COLUMN ai INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE deals ADD COLUMN needs_manager INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX idx_wa_ai ON wa_messages(client_id, ai, ts);
  `
];

function migrate() {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
  const row = db.prepare("SELECT value FROM meta WHERE key = 'version'").get();
  let version = row ? Number(row.value) : 0;
  while (version < MIGRATIONS.length) {
    tx(() => {
      db.exec(MIGRATIONS[version]);
      version += 1;
      db.prepare("INSERT INTO meta (key, value) VALUES ('version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(version));
    });
  }
}

let depth = 0;
function tx(fn) {
  if (depth > 0) return fn();
  depth += 1;
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    depth -= 1;
  }
}

// Демо-товары, чтобы было на чём попробовать. Помечены как демо в мета.
function seedDemo() {
  const have = db.prepare('SELECT COUNT(*) AS n FROM products').get().n;
  if (have > 0) return false;
  tx(() => {
    const cats = ['Верхняя одежда', 'Комбинезоны', 'Головные уборы', 'Обувь', 'Подростковая одежда', 'Домашняя'];
    const catId = {};
    cats.forEach((c, i) => {
      const r = db.prepare('INSERT INTO categories (name, sort) VALUES (?, ?)').run(c, i);
      catId[c] = Number(r.lastInsertRowid);
    });
    const items = [
      ['Куртка зимняя «Полярник»', 'KR-221', 'красный', 'Верхняя одежда', 18900, 11000, { 98: 2, 104: 2, 110: 1, 116: 1 }],
      ['Комбинезон утеплённый', 'KM-104', 'синий', 'Комбинезоны', 24500, 14000, { 92: 2, 98: 0, 104: 1, 110: 3 }],
      ['Шапка вязаная', 'SH-050', 'молочный', 'Головные уборы', 4900, 2300, { 48: 5, 50: 6, 52: 3 }],
      ['Варежки непромокаемые', 'VR-012', 'серый', 'Головные уборы', 3500, 1800, { S: 1, M: 1, L: 0 }],
      ['Свитшот хлопковый', 'SV-310', 'зелёный', 'Домашняя', 7800, 4100, { 98: 3, 104: 4, 110: 2 }],
      ['Брюки утеплённые', 'BR-115', 'чёрный', 'Верхняя одежда', 9900, 5200, { 104: 2, 110: 2, 116: 1 }],
      ['Пижама «Кит»', 'PJ-001', 'голубой', 'Домашняя', 6500, 3300, { 92: 4, 98: 4, 104: 3 }],
      ['Ботинки зимние', 'BT-030', 'коричневый', 'Обувь', 16500, 9500, { 28: 0, 29: 0, 30: 1 }],
      ['Пуховик подростковый', 'PH-158', 'чёрный', 'Подростковая одежда', 29900, 17500, { 146: 1, 152: 2, 158: 1, 164: 0 }],
      ['Худи подростковое', 'HD-160', 'серый', 'Подростковая одежда', 12500, 6900, { 146: 1, 152: 3, 158: 2 }]
    ];
    for (const [name, sku, color, cat, price, cost, sizes] of items) {
      const p = db.prepare('INSERT INTO products (name, sku, color, category_id, price, cost) VALUES (?, ?, ?, ?, ?, ?)')
        .run(name, sku, color, catId[cat], price, cost);
      let sort = 0;
      for (const [size, stock] of Object.entries(sizes)) {
        db.prepare('INSERT INTO variants (product_id, size, stock, sort) VALUES (?, ?, ?, ?)').run(Number(p.lastInsertRowid), size, stock, sort++);
      }
    }
    db.prepare('INSERT INTO suppliers (name) VALUES (?), (?)').run('Поставщик 1', 'Поставщик 2');
    db.prepare("INSERT INTO meta (key, value) VALUES ('demo', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
  });
  return true;
}

function isDemo() {
  const r = db.prepare("SELECT value FROM meta WHERE key = 'demo'").get();
  return !!(r && r.value === '1');
}

module.exports = { db, tx, migrate, seedDemo, isDemo, DB_PATH, DATA_DIR };
