// Клиент Arzan Pay и проверка подписи webhook.
const crypto = require('node:crypto');

const base = () => process.env.ARZAN_BASE_URL || 'https://pay.arzan.cloud/api';
// Безопасное умолчание: боевой режим включается только явным ARZAN_SANDBOX=false
const isSandbox = () => process.env.ARZAN_SANDBOX !== 'false';

async function call(method, path, body, headers = {}) {
  if (!process.env.ARZAN_API_KEY) throw new Error('ARZAN_API_KEY не задан');
  const res = await fetch(base() + path, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.ARZAN_API_KEY}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = data.code || (typeof data.error === 'string' ? data.error : data.error?.code) || 'unknown';
    const err = new Error(`Arzan Pay ${res.status} ${code}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// В боевом режиме поле is_sandbox не отправляется совсем
const sandboxField = () => (isSandbox() ? { is_sandbox: true } : {});

// Одноразовая ссылка на 5 минут. На каждую попытку оплаты нужен новый orderId:
// с прежним external_order_id сервис вернёт старую, уже использованную ссылку.
const createPayment = (amount, orderId, comment = 'Курс: ИИ-мультфильм') =>
  call('POST', '/v1/payment-links',
    { amount, comment, external_order_id: orderId, ...sandboxField() },
    { 'Idempotency-Key': orderId });

// Счёт на номер, живёт 24 часа. К сайту не подключён: иначе чужим людям
// можно было бы слать счета, вводя любые номера.
const createInvoice = (amount, phoneNumber, orderId) =>
  call('POST', '/v1/invoices',
    { amount, phone_number: phoneNumber, description: 'Курс: ИИ-мультфильм', external_order_id: orderId, ...sandboxField() },
    { 'Idempotency-Key': orderId });

const getInvoice = (id) => call('GET', `/v1/invoices/${encodeURIComponent(id)}`);
const simulate = (id, status) => call('POST', `/v1/sandbox/invoices/${encodeURIComponent(id)}/simulate`, { status });

const listWebhooks = async () => (await call('GET', '/v1/webhooks')).data || [];
const createWebhook = (url, name) => call('POST', '/v1/webhooks', { url, name, events: ['invoice.status_changed', 'invoice.refunded'] });
const deleteWebhook = (id) => call('DELETE', `/v1/webhooks/${encodeURIComponent(id)}`);

function verifySignature(rawBody, timestamp, signature, secret, now = Date.now()) {
  if (!secret || !/^\d{1,12}$/.test(timestamp || '')) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected = Buffer.from(
    'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex'));
  const got = Buffer.from(String(signature || ''));
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

module.exports = { createPayment, createInvoice, getInvoice, simulate, listWebhooks, createWebhook, deleteWebhook, verifySignature, isSandbox };
