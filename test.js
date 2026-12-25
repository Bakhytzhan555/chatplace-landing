const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SECRET = 'whsec_test';
Object.assign(process.env, { ARZAN_API_KEY: 'test_key', ARZAN_WEBHOOK_SECRET: SECRET, ARZAN_SANDBOX: 'false', ACCESS_URL: 'https://example.com/course', TASK_MIN_SECONDS: '0.3', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pay-')) });

const calls = [];
const fake = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c;
  calls.push({ url: req.url, auth: req.headers.authorization, body: b ? JSON.parse(b) : null });
  if (req.url.endsWith('/webhooks')) { res.writeHead(200); return res.end(JSON.stringify(req.method === 'GET' ? { data: [] } : { id: 'wh_1', secret: 'whsec_auto' })); }
  res.writeHead(201, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ id: 'qr_1', payment_url: 'https://pay.kaspi.kz/pay/1', unified_qr: 'https://qr.kaspi.kz/1', expires_at: new Date(Date.now() + 3e5).toISOString() }));
});
const server = require('./server');
let url;
test.before(async () => {
  await new Promise((r) => fake.listen(0, r)); process.env.ARZAN_BASE_URL = `http://127.0.0.1:${fake.address().port}/api`;
  await new Promise((r) => server.listen(0, r)); url = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { fake.close(); server.close(); fake.closeAllConnections(); server.closeAllConnections(); require('./db').close(); });

const order = async (plan, task) => (await fetch(url + '/api/orders', { method: 'POST', body: JSON.stringify({ plan, task, amount: 1 }) })).json();
const post = async (p, b) => (await fetch(url + p, { method: 'POST', body: JSON.stringify(b || {}) })).json();
const status = async (id) => (await fetch(`${url}/api/orders/${id}`)).json();
let n = 0;
async function hook(o, st, opt = {}) {
  const id = opt.id || `evt_${++n}`;
  const raw = JSON.stringify({ event: opt.event || 'invoice.status_changed', event_id: id, invoice: { external_order_id: o.orderId, amount: `${o.amount}.00`, status: st, is_sandbox: false, ...opt.invoice } });
  const ts = String(opt.ts || Math.floor(Date.now() / 1000));
  const sig = 'sha256=' + crypto.createHmac('sha256', opt.secret || SECRET).update(`${ts}.${raw}`).digest('hex');
  return (await fetch(url + '/webhook', { method: 'POST', headers: { 'X-Webhook-Id': opt.header || id, 'X-Webhook-Timestamp': ts, 'X-Webhook-Signature': sig }, body: raw + (opt.tail || '') })).status;
}

test('цену 11 000 даёт только выполненное задание', async () => {
  const { task } = await post('/api/task');
  assert.equal((await post('/api/task/check', { task })).state, 'early');
  for (const t of [undefined, 'x', task.replace(/.$/, (c) => (c === '0' ? '1' : '0')), task]) assert.equal((await order('super', t)).error, 'task_required');
  await new Promise((r) => setTimeout(r, 350));
  assert.equal((await post('/api/task/check', { task })).state, 'done');
  const o = await order('super', task);
  assert.equal(o.amount, 11000);
  const c = calls.at(-1);
  assert.equal(c.url, '/api/v1/payment-links'); assert.equal(c.auth, 'Bearer test_key');
  assert.deepEqual([c.body.amount, c.body.external_order_id, 'is_sandbox' in c.body], [11000, o.orderId, false]);
  assert.equal((await order('base')).amount, 33000);
  assert.equal((await order('constructor')).error, 'bad_plan');
});
test('подпись: подделка, старое время и изменённое тело дают 401', async () => {
  const o = await order('base');
  assert.equal(await hook(o, 'paid', { secret: 'x' }), 401);
  assert.equal(await hook(o, 'paid', { ts: Math.floor(Date.now() / 1000) - 301 }), 401);
  assert.equal(await hook(o, 'paid', { tail: ' ' }), 401);
  assert.equal((await fetch(url + '/webhook', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await status(o.orderId)).status, 'pending');
});
test('оплата открывает доступ, дубль и запоздалый expired ничего не меняют', async () => {
  const o = await order('base');
  assert.equal((await status(o.orderId)).accessUrl, undefined);
  assert.equal(await hook(o, 'paid', { id: 'evt_same' }), 200);
  assert.equal(await hook(o, 'refunded', { id: 'evt_same' }), 200);
  assert.equal(await hook(o, 'expired'), 200);
  assert.deepEqual(await status(o.orderId), { status: 'paid', amount: 33000, accessUrl: 'https://example.com/course' });
  assert.equal(await hook(o, 'paid', { header: 'evt_other' }), 400);
});
test('canceled, expired, failed; поздняя оплата после expired проходит', async () => {
  for (const s of ['canceled', 'failed', 'expired']) {
    const o = await order('base'); await hook(o, s); assert.equal((await status(o.orderId)).status, s);
    if (s === 'expired') { await hook(o, 'paid'); assert.equal((await status(o.orderId)).status, 'paid'); }
  }
});
test('возврат: полный закрывает доступ, частичный нет', async () => {
  const o = await order('base'); await hook(o, 'paid');
  await hook(o, 'paid', { event: 'invoice.refunded', invoice: { refunded_amount: '1000.00' } });
  assert.equal((await status(o.orderId)).status, 'paid');
  await hook(o, 'refunded', { event: 'invoice.refunded', invoice: { refunded_amount: '33000.00' } });
  const s = await status(o.orderId); assert.equal(s.status, 'refunded'); assert.equal(s.accessUrl, undefined);
});
test('чужая сумма и чужой режим не засчитываются', async () => {
  const o = await order('base');
  await hook(o, 'paid', { invoice: { amount: '1.00' } });
  await hook(o, 'paid', { invoice: { is_sandbox: true } });
  assert.equal((await status(o.orderId)).status, 'pending');
});
test('слишком частые заказы ограничены', async () => {
  let last; for (let i = 0; i < 11; i++) last = await order('base');
  assert.equal(last.error, 'too_many');
});
test('тест: is_sandbox отправляется, оплата засчитана, но ссылка на курс не выдаётся', async () => {
  process.env.ARZAN_SANDBOX = 'true';
  const o = { orderId: require('node:crypto').randomUUID(), amount: 11000 };
  await require('./arzan').createPayment(11000, o.orderId); assert.equal(calls.at(-1).body.is_sandbox, true);
  const db = require('./db'); db.addOrder(o.orderId, 11000, true); db.setPaymentId(o.orderId, 'qr_9');
  assert.equal((await fetch(`${url}/api/orders/${o.orderId}/test-pay`, { method: 'POST' })).status, 200);
  assert.equal(calls.at(-1).url, '/api/v1/sandbox/invoices/qr_9/simulate');
  await hook(o, 'paid', { invoice: { is_sandbox: true } });
  assert.deepEqual(await status(o.orderId), { status: 'paid', amount: 11000, test: true });
  process.env.ARZAN_SANDBOX = 'false';
  assert.equal((await fetch(`${url}/api/orders/${o.orderId}/test-pay`, { method: 'POST' })).status, 404);
});
test('webhook создаётся сам один раз, секрет сохраняется', async () => {
  const s = require('./setup'); delete process.env.ARZAN_WEBHOOK_SECRET;
  assert.equal(await s.ensureWebhook('site.example'), true);
  const c = calls.at(-1); assert.deepEqual([c.url, c.body.url], ['/api/v1/webhooks', 'https://site.example/webhook']);
  assert.equal(s.webhookSecret(), 'whsec_auto');
  const n1 = calls.length; await s.ensureWebhook('site.example'); assert.equal(calls.length, n1);
  assert.equal(await hook(await Promise.resolve({ orderId: 'x', amount: 1 }), 'paid', { secret: 'whsec_auto' }), 200);
  process.env.ARZAN_WEBHOOK_SECRET = SECRET;
});
