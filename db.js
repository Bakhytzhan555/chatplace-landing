// Заказы и обработанные события. SQLite встроен в Node, пакеты не нужны.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const dir = process.env.DATA_DIR || './data';
fs.mkdirSync(dir, { recursive: true });
const db = new DatabaseSync(path.join(dir, 'orders.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    sandbox INTEGER NOT NULL,
    payment_id TEXT,
    refunded_amount TEXT,
    created_at TEXT NOT NULL,
    paid_at TEXT
  );
  CREATE TABLE IF NOT EXISTS webhook_events (id TEXT PRIMARY KEY, received_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// Старые базы создавались без тарифа в заказе
if (!db.prepare('PRAGMA table_info(orders)').all().some((c) => c.name === 'plan')) db.exec("ALTER TABLE orders ADD COLUMN plan TEXT NOT NULL DEFAULT 'course'");

const q = {
  add: db.prepare('INSERT INTO orders (id, amount, sandbox, created_at, plan) VALUES (?, ?, ?, ?, ?)'),
  get: db.prepare('SELECT * FROM orders WHERE id = ?'),
  sold: db.prepare("SELECT id FROM orders WHERE plan = ? AND sandbox = 0 AND status = 'paid'"),
  link: db.prepare('UPDATE orders SET payment_id = ? WHERE id = ?'),
  status: db.prepare('UPDATE orders SET status = ?, paid_at = COALESCE(paid_at, ?) WHERE id = ?'),
  refund: db.prepare('UPDATE orders SET refunded_amount = ? WHERE id = ?'),
  getSet: db.prepare('SELECT value FROM settings WHERE key = ?'),
  putSet: db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)'),
  seen: db.prepare('INSERT OR IGNORE INTO webhook_events (id, received_at) VALUES (?, ?)'),
};

// Порядок событий не гарантирован: запоздалый expired не должен отменить оплату,
// а оплата после expired (late) должна пройти.
function canMove(from, to) {
  if (from === to || from === 'refunded') return false;
  if (from === 'paid') return to === 'refunded';
  return ['paid', 'failed', 'canceled', 'expired', 'refunded'].includes(to);
}

// Применяет данные счёта к заказу. Возвращает, что произошло, для журнала.
function applyInvoice(invoice) {
  const order = q.get.get(String(invoice?.external_order_id || ''));
  if (!order) return 'заказ не найден';
  if (!!invoice.is_sandbox !== !!order.sandbox) return 'режим не совпал (тест/бой)';
  if (Number(invoice.amount) !== order.amount) return 'сумма не совпала';
  if (Number(invoice.refunded_amount) > 0) q.refund.run(String(invoice.refunded_amount), order.id);
  if (!canMove(order.status, invoice.status)) return `без изменений (${order.status})`;
  q.status.run(invoice.status, invoice.status === 'paid' ? invoice.paid_at || new Date().toISOString() : null, order.id);
  return `${order.status} → ${invoice.status}`;
}

// Отметка о событии и изменение заказа в одной транзакции: либо сохранится всё,
// либо ничего, и тогда повторная доставка сработает.
function processEvent(eventId, invoice) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const fresh = q.seen.run(eventId, new Date().toISOString()).changes === 1;
    const result = !fresh ? 'дубль' : invoice ? applyInvoice(invoice) : 'событие не обрабатывается';
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = {
  addOrder: (id, amount, sandbox, plan = 'course') => q.add.run(id, amount, sandbox ? 1 : 0, new Date().toISOString(), plan),
  // TEST_ORDERS: номера заказов через запятую, которые владелец оплатил сам для проверки
  sold: (plan) => { const own = (process.env.TEST_ORDERS || '').split(',').map((s) => s.trim()); return q.sold.all(plan).filter((o) => !own.includes(o.id)).length; },
  getOrder: (id) => q.get.get(id),
  setPaymentId: (id, paymentId) => q.link.run(paymentId, id),
  setFailed: (id) => q.status.run('failed', null, id),
  getSetting: (k) => q.getSet.get(k)?.value,
  setSetting: (k, v) => q.putSet.run(k, v),
  applyInvoice, processEvent, close: () => db.close(),
};
