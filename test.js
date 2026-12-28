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
test.after(() => { fake.close(); server.close(); fake.closeAllConnections(); server.closeAllConnections(); require('./db').close(); require('./gate').close(); });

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

test('урок открывает только выполненное задание', async () => {
  process.env.LESSON_VIDEO_URL = 'https://youtu.be/abc123def45';
  const { task } = await post('/api/task');
  for (const t of [undefined, 'x', task.replace(/.$/, (c) => (c === '0' ? '1' : '0')), task]) assert.deepEqual(await post('/api/lesson', { task: t }), { open: false });
  assert.equal((await post('/api/task/check', { task })).state, 'early');
  await new Promise((r) => setTimeout(r, 350));
  assert.deepEqual(await post('/api/lesson', { task }), { open: true, video: 'https://youtu.be/abc123def45', offerAt: 180 });
  assert.match(await (await fetch(url + '/sabaq')).text(), /payb/);
});
test('цену 6 990 задаёт сервер, запрос к Arzan правильный', async () => {
  const o = await order('course');
  assert.equal(o.amount, 6990);
  const c = calls.at(-1);
  assert.equal(c.url, '/api/v1/payment-links'); assert.equal(c.auth, 'Bearer test_key');
  assert.deepEqual([c.body.amount, c.body.external_order_id, 'is_sandbox' in c.body], [6990, o.orderId, false]);
  for (const p of ['super', 'base', 'constructor']) assert.equal((await order(p)).error, 'bad_plan');
});
test('подпись: подделка, старое время и изменённое тело дают 401', async () => {
  const o = await order('course');
  assert.equal(await hook(o, 'paid', { secret: 'x' }), 401);
  assert.equal(await hook(o, 'paid', { ts: Math.floor(Date.now() / 1000) - 301 }), 401);
  assert.equal(await hook(o, 'paid', { tail: ' ' }), 401);
  assert.equal((await fetch(url + '/webhook', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await status(o.orderId)).status, 'pending');
});
test('оплата открывает доступ, дубль и запоздалый expired ничего не меняют', async () => {
  const o = await order('course');
  assert.equal((await status(o.orderId)).accessUrl, undefined);
  assert.equal(await hook(o, 'paid', { id: 'evt_same' }), 200);
  assert.equal(await hook(o, 'refunded', { id: 'evt_same' }), 200);
  assert.equal(await hook(o, 'expired'), 200);
  assert.deepEqual(await status(o.orderId), { status: 'paid', amount: 6990, plan: 'course', accessUrl: 'https://example.com/course' });
  assert.equal(await hook(o, 'paid', { header: 'evt_other' }), 400);
});
test('canceled, expired, failed; поздняя оплата после expired проходит', async () => {
  for (const s of ['canceled', 'failed', 'expired']) {
    const o = await order('course'); await hook(o, s); assert.equal((await status(o.orderId)).status, s);
    if (s === 'expired') { await hook(o, 'paid'); assert.equal((await status(o.orderId)).status, 'paid'); }
  }
});
test('возврат: полный закрывает доступ, частичный нет', async () => {
  const o = await order('course'); await hook(o, 'paid');
  await hook(o, 'paid', { event: 'invoice.refunded', invoice: { refunded_amount: '1000.00' } });
  assert.equal((await status(o.orderId)).status, 'paid');
  await hook(o, 'refunded', { event: 'invoice.refunded', invoice: { refunded_amount: '6990.00' } });
  const s = await status(o.orderId); assert.equal(s.status, 'refunded'); assert.equal(s.accessUrl, undefined);
});
test('чужая сумма и чужой режим не засчитываются', async () => {
  const o = await order('course');
  await hook(o, 'paid', { invoice: { amount: '1.00' } });
  await hook(o, 'paid', { invoice: { is_sandbox: true } });
  assert.equal((await status(o.orderId)).status, 'pending');
});
test('слишком частые заказы ограничены', async () => {
  let last; for (let i = 0; i < 11; i++) last = await order('course');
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
  assert.deepEqual(await status(o.orderId), { status: 'paid', amount: 11000, plan: 'course', test: true });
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

test('insta: 5 000 и 990 разделены, 990 не выдаёт курс, места считаются', async () => {
  process.env.INSTA_ACCESS_URL = 'https://example.com/insta';
  const make = async (plan) => (await fetch(url + '/api/orders', { method: 'POST', headers: { 'X-Real-Ip': '10.0.0.9' }, body: JSON.stringify({ plan }) })).json(); // отдельный IP, чтобы не упереться в лимит
  const a = await make('insta'), b = await make('insta990');
  assert.deepEqual([a.amount, b.amount], [5000, 990]);
  await hook(a, 'paid'); await hook(b, 'paid');
  assert.equal((await status(a.orderId)).accessUrl, 'https://example.com/insta');
  const s = await status(b.orderId);
  assert.equal(s.accessUrl, undefined); assert.ok(s.until > Date.now() + 23 * 3600e3);
  assert.deepEqual(await (await fetch(url + '/api/seats')).json(), { price: 5000, seats: 20, left: 19, next: 11970 });
  process.env.TEST_ORDERS = a.orderId;
  assert.deepEqual(await (await fetch(url + '/api/seats')).json(), { price: 5000, seats: 20, left: 20, next: 11970 });
  const db = require('./db'), pay = (from, to) => { for (let i = from; i < to; i++) { db.addOrder('t' + i, 5000, false, 'insta'); db.applyInvoice({ external_order_id: 't' + i, amount: 5000, status: 'paid', is_sandbox: false }); } };
  const now = async () => (await fetch(url + '/api/seats')).json();
  pay(0, 19); assert.deepEqual(await now(), { price: 5000, seats: 20, left: 1, next: 11970 });
  pay(19, 20); assert.deepEqual(await now(), { price: 11970, seats: 300, left: 300, next: 23970 });
  assert.equal((await make('insta')).amount, 11970);
  assert.match(await (await fetch(url + '/3jol')).text(), /T=\{"price":11970,"seats":300,"left":300/);
  pay(20, 320); assert.deepEqual(await now(), { price: 23970, seats: 0, left: 0, next: null });
  assert.equal((await fetch(url + '/3jol')).status, 200);
  assert.equal((await fetch(url + '/img/me.jpg')).headers.get('content-type'), 'image/jpeg');
  assert.equal((await fetch(url + '/img/../server.js')).status, 404);
});

const G = 'bakhytzhan.ketti\n178 тыс. подписчики 210 подписки\nВы подписаны Сообщение';
const jpg = (s) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(3000, s)]).toString('base64');
const call = async (p, b, cookie) => { const r = await fetch(url + p, { method: b ? 'POST' : 'GET', headers: cookie ? { cookie } : {}, body: b && JSON.stringify(b) }); return { code: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0], ...(await r.json()) }; };

test('скрин мәтіні: жазылған, жазылмаған, бөтен профиль', () => {
  const { check } = require('./public/check.js');
  const ok = (t) => check(t).ok;
  assert.ok(ok(G)); assert.ok(ok('bakhytzhan.ketli\nBы подписаны v Сообщение')); assert.ok(ok('bakhytzhan.ketti 178K followers 210 following\nFollowing Message'));
  assert.ok(!ok('bakhytzhan.ketti 178 тыс. подписчики 210 подписки\nПодписаться Сообщение\nПодписаны: aigul и ещё 3'));
  assert.ok(!ok('bakhytzhan.ketti 178K followers 210 following Follow Message')); assert.ok(!ok('bakhytzhan.ketti followers following Follow back Message'));
  assert.ok(!ok('batylbol 15 подписчики Вы подписаны Сообщение')); assert.ok(!ok('')); assert.ok(!ok('bakhytzhan.ketti Редактировать профиль подписки подписки'));
});
test('скрин доступ береді, қайталанған скрин бермейді, 2 құрылғы', async () => {
  const u = await call('/api/tegin', { ocr: G, img: jpg('a') });
  assert.equal(u.status, 'ok');
  assert.equal((await call('/api/tegin', { ocr: G, img: jpg('a') })).status, 'exists');
  assert.equal((await call('/api/tegin', { ocr: 'басқа мәтін осында тұр', img: jpg('b') })).status, 'no');
  assert.equal((await call('/api/tegin/mine', { t: u.token })).password, u.password);
  assert.equal((await call('/api/kabinet')).code, 401);
  assert.equal((await call('/api/kabinet/login', { login: u.login, password: 'xxxxxxxxx' })).code, 401);
  const c = []; for (let i = 0; i < 3; i++) c.push((await call('/api/kabinet/login', { login: u.login, password: u.password })).cookie);
  assert.deepEqual(await Promise.all(c.map(async (x) => (await call('/api/kabinet', null, x)).code)), [401, 200, 200]);
});
test('басқару: кілт, таймер, сабақ, бұғаттау', async () => {
  assert.equal((await call('/api/basqaru', { key: '' })).code, 401);
  process.env.ADMIN_KEY = 'k1'; const a = (b) => call('/api/basqaru', { key: 'k1', ...b });
  assert.equal((await call('/api/basqaru', { key: 'k2' })).code, 401);
  await a({ do: 'lesson', title: 'Сабақ', url: 'https://youtu.be/abcdefghijk?si=1' });
  assert.equal((await a({ do: 'lesson', title: 'x', url: 'javascript:alert(1)' })).code, 400);
  const g = (await a({ do: 'give' })).given;
  const ck = (await call('/api/kabinet/login', g)).cookie;
  assert.match((await call('/api/kabinet', null, ck)).lessons[0].src, /embed\/abcdefghijk/);
  assert.ok(!JSON.stringify(await call('/api/tegin')).includes('youtu'));
  const s = await a({ do: 'start' }); assert.ok(s.open && s.until - s.now > 86_390_000);
  await a({ do: 'close' }); assert.equal((await call('/api/tegin', { ocr: G, img: jpg('c') })).status, 'shut');
  assert.equal((await call('/api/kabinet', null, ck)).code, 200);
  await a({ do: 'block', login: g.login }); assert.equal((await call('/api/kabinet', null, ck)).code, 401);
});
