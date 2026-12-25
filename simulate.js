// Тестовая оплата: npm run simulate -- <qr_id> [paid|canceled|failed]
const arzan = require('./arzan');
const [id, status = 'paid'] = process.argv.slice(2);
if (!id) { console.error('Укажите id платежа (qr_...). Он виден в кабинете Arzan Pay.'); process.exit(1); }
if (!arzan.isSandbox()) { console.error('Работает только при ARZAN_SANDBOX=true'); process.exit(1); }
arzan.simulate(id, status).then(() => console.log('Готово:', id, status), (e) => { console.error(e.message); process.exit(1); });
