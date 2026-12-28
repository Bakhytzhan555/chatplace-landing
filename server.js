const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const arzan = require('./arzan');
const db = require('./db');
const qrSvg = require('./qr');
const setup = require('./setup');
const makeGate = require('./gate');

// Цену задаёт сервер. Браузер присылает только название тарифа.
// insta: курс со страницы /3jol, insta990: повторное открытие видео на сутки.
const PRICES = { course: 6990, insta: null, insta990: 990 };
// Ступени цены insta: seats — настоящее число мест по этой цене, у последней его нет.
// Страница показывает ровно эти числа, поэтому меняйте их только здесь.
const TIERS = [{ price: 5000, seats: 20 }, { price: 11970, seats: 300 }, { price: 23970 }];
function tier() {
  let sold = db.sold('insta'), i = 0;
  while (TIERS[i].seats && sold >= TIERS[i].seats) sold -= TIERS[i++].seats;
  const t = TIERS[i];
  return t.seats ? { price: t.price, seats: t.seats, left: t.seats - sold, next: TIERS[i + 1].price } : { price: t.price, seats: 0, left: 0, next: null };
}
const COMMENTS = { insta: 'Курс: Instagram монетизация', insta990: 'Видео сабақ, 24 сағат' };
const REOPEN_MS = 24 * 3600_000;
const file = (n) => fs.readFileSync(path.join(__dirname, 'public', n));
const PAGES = { '/': file('index.html'), '/index.html': file('index.html'), '/sabaq': file('sabaq.html'), '/sabaq/': file('sabaq.html') };

PAGES['/3jol'] = PAGES['/3jol/'] = file('3jol.html');
const KURS = file('kurs.html');
for (const n of ['tegin', 'kabinet', 'basqaru']) PAGES[`/${n}`] = PAGES[`/${n}/`] = file(n + '.html');
const CHECK_JS = file('check.js');
const IMAGES = Object.fromEntries(fs.readdirSync(path.join(__dirname, 'public', 'img')).filter((n) => n.endsWith('.jpg')).map((n) => ['/img/' + n, file('img/' + n)]));

const json = (res, code, data) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.pause(); }
      else parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

// Простая защита от накрутки: не больше N запросов за окно
function limiter(max, windowMs) {
  const hits = new Map();
  setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (v.until < t) hits.delete(k); }, windowMs).unref();
  return (key) => {
    const t = Date.now();
    let h = hits.get(key);
    if (!h || h.until < t) hits.set(key, (h = { n: 0, until: t + windowMs }));
    return ++h.n <= max;
  };
}
const perIp = limiter(10, 10 * 60_000);
const gateRoute = makeGate({ json, readRaw, limiter });
const total = limiter(25, 60_000); // у Arzan Pay лимит 30 боевых операций в минуту

// Задание за супермонету открывает бесплатный урок: зарегистрироваться в ChatPlace. Подтверждения от ChatPlace
// нет, поэтому сервер проверяет, что задание начато и на него ушло не меньше минуты.
const TASK_MIN_MS = Number(process.env.TASK_MIN_SECONDS || 60) * 1000;
let taskKey = db.getSetting('task_key');
if (!taskKey) db.setSetting('task_key', (taskKey = crypto.randomBytes(32).toString('hex')));
const taskSign = (s) => crypto.createHmac('sha256', taskKey).update(s).digest('hex');
const newTask = () => { const s = `${Date.now()}.${crypto.randomBytes(8).toString('hex')}`; return `${s}.${taskSign(s)}`; };
function taskState(token) {
  const m = /^((\d{13})\.[0-9a-f]{16})\.([0-9a-f]{64})$/.exec(String(token || ''));
  if (!m || !crypto.timingSafeEqual(Buffer.from(m[3]), Buffer.from(taskSign(m[1])))) return 'none';
  const age = Date.now() - Number(m[2]);
  return age > 30 * 86_400_000 ? 'none' : age < TASK_MIN_MS ? 'early' : 'done';
}

async function createOrder(req, res) {
  let body;
  try { body = JSON.parse(await readRaw(req, 2048)); } catch { return json(res, 400, { error: 'bad_request' }); }
  const amount = Object.hasOwn(PRICES, body?.plan) ? PRICES[body.plan] ?? tier().price : null;
  if (!amount) return json(res, 400, { error: 'bad_plan' });
  const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
  if (!perIp(ip) || !total('all')) return json(res, 429, { error: 'too_many' });

  const id = crypto.randomUUID();
  db.addOrder(id, amount, arzan.isSandbox(), body.plan); // до запроса, чтобы webhook всегда нашёл заказ
  try {
    const p = await arzan.createPayment(amount, id, COMMENTS[body.plan]);
    db.setPaymentId(id, p.id);
    console.log('заказ', id, 'платёж', p.id, amount);
    json(res, 201, { orderId: id, amount, paymentUrl: p.payment_url, qrSvg: qrSvg(p.unified_qr || p.payment_url), expiresAt: p.expires_at, sandbox: arzan.isSandbox() });
  } catch (e) {
    console.error('createPayment', id, e.message);
    db.setFailed(id);
    json(res, 502, { error: 'payment_unavailable' });
  }
}

const lastCheck = new Map();
setInterval(() => lastCheck.clear(), 60 * 60_000).unref();

async function orderStatus(res, id) {
  let o = db.getOrder(id);
  if (!o) return json(res, 404, { error: 'not_found' });
  // Запасной путь, если webhook не дошёл: раз в 15 секунд спрашиваем сами
  const age = Date.now() - Date.parse(o.created_at);
  if (['pending', 'expired'].includes(o.status) && o.payment_id && age > 20_000 && age < 30 * 60_000 && Date.now() - (lastCheck.get(id) || 0) > 15_000) {
    lastCheck.set(id, Date.now());
    try { db.applyInvoice(await arzan.getInvoice(o.payment_id)); o = db.getOrder(id); } catch (e) { console.error('getInvoice', id, e.message); }
  }
  // 990 ₸ открывает только видео, ссылку на курс не выдаёт
  if (o.plan === 'insta990') return json(res, 200, { status: o.status, amount: o.amount, plan: o.plan, ...(o.sandbox ? { test: true } : {}), ...(o.status === 'paid' ? { until: Date.parse(o.paid_at) + REOPEN_MS } : {}) });
  const access = o.plan === 'insta' ? process.env.INSTA_ACCESS_URL : process.env.ACCESS_URL;
  json(res, 200, { status: o.status, amount: o.amount, plan: o.plan, // Тестовая оплата ссылку на курс не открывает, иначе её получил бы любой
    ...(o.sandbox ? { test: true } : o.status === 'paid' ? { accessUrl: access || null } : {}) });
}

// Кнопка «тест төлем»: просит песочницу Arzan Pay изобразить оплату. Денег не касается.
async function testPay(req, res, id) {
  const o = db.getOrder(id);
  if (!arzan.isSandbox() || !o?.sandbox || !o.payment_id) return json(res, 404, { error: 'not_found' });
  if (!perIp('t' + (req.headers['x-real-ip'] || req.socket.remoteAddress))) return json(res, 429, { error: 'too_many' });
  await arzan.simulate(o.payment_id, 'paid');
  json(res, 200, { ok: true });
}

async function webhook(req, res) {
  const raw = await readRaw(req, 256 * 1024); // Buffer, JSON пока не трогаем
  const h = req.headers;
  if (!arzan.verifySignature(raw, h['x-webhook-timestamp'], h['x-webhook-signature'], setup.webhookSecret())) {
    console.warn('webhook: подпись не прошла');
    return json(res, 401, { error: 'bad_signature' });
  }
  let e;
  try { e = JSON.parse(raw); } catch { return json(res, 400, { error: 'bad_json' }); }
  // X-Webhook-Id не входит в подпись, поэтому главный источник: event_id из тела
  const eventId = e?.event_id;
  if (typeof eventId !== 'string' || !eventId || (h['x-webhook-id'] && h['x-webhook-id'] !== eventId)) return json(res, 400, { error: 'bad_event_id' });
  const known = ['invoice.status_changed', 'invoice.refunded'].includes(e.event);
  // Запись в базу занимает миллисекунды. Сначала сохраняем, потом 200: если база
  // недоступна, уйдёт 500 и сервис пришлёт событие снова.
  const result = db.processEvent(eventId, known ? e.invoice : null);
  json(res, 200, { ok: true });
  console.log('webhook', e.event, e.invoice?.external_order_id || '-', result);
}

const server = http.createServer(async (req, res) => {
  try {
    const p = req.url.split('?')[0];
    if (req.method === 'POST' && p === '/webhook') return await webhook(req, res);
    if (req.method === 'POST' && p === '/api/orders') return await createOrder(req, res);
    const m = /^\/api\/orders\/([0-9a-f-]{36})$/.exec(p);
    if (req.method === 'GET' && m) return await orderStatus(res, m[1]);
    if (req.method === 'POST' && p === '/api/task') return json(res, 201, { task: newTask() });
    if (req.method === 'POST' && p === '/api/task/check') {
      let b; try { b = JSON.parse(await readRaw(req, 2048)); } catch { b = null; }
      return json(res, 200, { state: taskState(b?.task) });
    }
    if (req.method === 'POST' && p === '/api/lesson') {
      let b; try { b = JSON.parse(await readRaw(req, 2048)); } catch { b = null; }
      const open = taskState(b?.task) === 'done';
      return json(res, 200, open ? { open, video: process.env.LESSON_VIDEO_URL || null, offerAt: Number(process.env.LESSON_OFFER_SECONDS) || 180 } : { open });
    }
    const sim = /^\/api\/orders\/([0-9a-f-]{36})\/test-pay$/.exec(p);
    if (req.method === 'POST' && sim) return await testPay(req, res, sim[1]);
    if (req.method === 'GET' && p === '/health') return json(res, 200, { ok: true, mode: arzan.isSandbox() ? 'test' : 'live', key: !!process.env.ARZAN_API_KEY, webhook: !!setup.webhookSecret(), lesson: !!process.env.LESSON_VIDEO_URL, access: !!process.env.ACCESS_URL, instaAccess: !!process.env.INSTA_ACCESS_URL, admin: !!process.env.ADMIN_KEY });
    // Личная страница покупателя: сам адрес и есть ключ, поэтому номер заказа случайный
    if ((req.method === 'GET' || req.method === 'HEAD') && /^\/kurs\/[0-9a-f-]{36}$/.test(p)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
      return res.end(req.method === 'HEAD' ? undefined : KURS);
    }
    if (req.method === 'GET' && p === '/api/seats') return json(res, 200, tier());
    if ((req.method === 'GET' || req.method === 'HEAD') && Object.hasOwn(IMAGES, p)) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
      return res.end(req.method === 'HEAD' ? undefined : IMAGES[p]);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && Object.hasOwn(PAGES, p)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
      const page = p.startsWith('/3jol') ? Buffer.from(String(PAGES[p]).replace(/\/\*TIER\*\/.*?\/\*END\*\//, () => JSON.stringify(tier()))) : PAGES[p];
      return res.end(req.method === 'HEAD' ? undefined : page);
    }
    if (req.method === 'GET' && p === '/check.js') { res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }); return res.end(CHECK_JS); }
    if (await gateRoute(req, res, p)) return;
    json(res, 404, { error: 'not_found' });
  } catch (e) {
    console.error(req.method, req.url.split('?')[0], e.message);
    if (!res.headersSent) json(res, e.status || 500, { error: 'server_error' });
  }
});

if (require.main === module) {
  for (const k of ['ARZAN_API_KEY', 'ACCESS_URL']) if (!process.env[k]) console.warn(`Не задана переменная ${k}`);
  server.listen(process.env.PORT || 3000, '0.0.0.0', () => { setup.start(); console.log(`Сервер запущен. Режим: ${arzan.isSandbox() ? 'ТЕСТ' : 'БОЕВОЙ'}`); });
}
module.exports = server;
