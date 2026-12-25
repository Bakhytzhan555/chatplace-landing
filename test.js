const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SECRET = 'whsec_test';
Object.assign(process.env, { ARZAN_API_KEY: 'test_key', ARZAN_WEBHOOK_SECRET: SECRET, ARZAN_SANDBOX: 'true', ACCESS_URL: 'https://example.com/course', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pay-')) });

const calls = [];
const fake = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c;
  calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(b) });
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

const order = async (plan) => (await fetch(url + '/api/orders', { method: 'POST', body: JSON.stringify({ plan, amount: 1 }) })).json();
const status = async (id) => (await fetch(`${url}/api/orders/${id}`)).json();
let n = 0;
async function hook(o, st, opt = {}) {
  const id = opt.id || `evt_${++n}`;
  const raw = JSON.stringify({ event: opt.event || 'invoice.status_changed', event_id: id, invoice: { external_order_id: o.orderId, amount: `${o.amount}.00`, status: st, is_sandbox: true, ...opt.invoice } });
  const ts = String(opt.ts || Math.floor(Date.now() / 1000));
  const sig = 'sha256=' + crypto.createHmac('sha256', opt.secret || SECRET).update(`${ts}.${raw}`).digest('hex');
  return (await fetch(url + '/webhook', { method: 'POST', headers: { 'X-Webhook-Id': opt.header || id, 'X-Webhook-Timestamp': ts, 'X-Webhook-Signature': sig }, body: raw + (opt.tail || '') })).status;
}

test('цену задаёт сервер, запрос к Arzan правильный', async () => {
  const o = await order('super');
  assert.equal(o.amount, 11000);
  const c = calls.at(-1);
  assert.equal(c.url, '/api/v1/payment-links'); assert.equal(c.auth, 'Bearer test_key');
  assert.deepEqual([c.body.amount, c.body.external_order_id, c.body.is_sandbox], [11000, o.orderId, true]);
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
  await hook(o, 'paid', { invoice: { is_sandbox: false } });
  assert.equal((await status(o.orderId)).status, 'pending');
});
test('слишком частые заказы ограничены', async () => {
  let last; for (let i = 0; i < 11; i++) last = await order('base');
  assert.equal(last.error, 'too_many');
});
test('в боевом режиме is_sandbox не отправляется', async () => {
  const { createPayment, createInvoice } = require('./arzan');
  process.env.ARZAN_SANDBOX = 'false';
  await createPayment(11000, 'live-1'); assert.equal('is_sandbox' in calls.at(-1).body, false);
  await createInvoice(33000, '77010000000', 'live-2'); assert.equal('is_sandbox' in calls.at(-1).body, false);
  assert.equal(calls.at(-1).url, '/api/v1/invoices');
  process.env.ARZAN_SANDBOX = 'true';
});
