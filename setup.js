// Сам создаёт webhook в Arzan Pay и хранит секрет в базе. В журнал секрет не пишется.
const arzan = require('./arzan');
const db = require('./db');
const NAME = 'course-site-auto';

const webhookSecret = () => process.env.ARZAN_WEBHOOK_SECRET || db.getSetting('webhook_secret');

async function ensureWebhook(domain = process.env.RAILWAY_PUBLIC_DOMAIN) {
  if (webhookSecret() || !process.env.ARZAN_API_KEY || !domain) return !!webhookSecret();
  const url = `https://${domain}/webhook`;
  // Остался наш старый webhook, а секрет потерян: его уже не узнать, заменяем
  const old = (await arzan.listWebhooks()).filter((w) => w.name === NAME && w.url === url);
  const hook = await arzan.createWebhook(url, NAME);
  if (!hook.secret) throw new Error('сервис не вернул секрет webhook');
  db.setSetting('webhook_secret', hook.secret);
  for (const w of old) await arzan.deleteWebhook(w.id).catch((e) => console.error('deleteWebhook', e.message));
  console.log('Webhook создан:', url);
  return true;
}

function start() {
  const attempt = () => ensureWebhook().catch((e) => { console.error('Webhook не создан:', e.message); return false; });
  attempt().then((ok) => {
    if (ok || !process.env.ARZAN_API_KEY) return;
    const t = setInterval(async () => { if (await attempt()) clearInterval(t); }, 5 * 60_000);
    t.unref();
  });
}
module.exports = { webhookSecret, ensureWebhook, start };
