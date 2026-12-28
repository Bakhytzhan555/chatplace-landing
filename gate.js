// Тегін сабақ: скринмен доступ беру (/tegin), кабинет (/kabinet), басқару (/basqaru).
// Төлем базасына тимейді, өз файлы бар.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { check } = require('./public/check.js');

const DEVICES = 2;
const SHOT_DAYS = 14;
const SHOT_MAX = 1500;
const dir = process.env.DATA_DIR || './data';
const shots = path.join(dir, 'shots');
fs.mkdirSync(shots, { recursive: true });
const db = new DatabaseSync(path.join(dir, 'gate.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (login TEXT PRIMARY KEY, ver INTEGER NOT NULL DEFAULT 1, token TEXT UNIQUE NOT NULL, shot TEXT UNIQUE, blocked INTEGER NOT NULL DEFAULT 0, note TEXT, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, login TEXT NOT NULL, seen INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS lessons (id INTEGER PRIMARY KEY, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const all = (sql, ...a) => db.prepare(sql).all(...a);
const kv = (k) => one('SELECT v FROM kv WHERE k = ?', k)?.v;
const put = (k, v) => run('INSERT OR REPLACE INTO kv VALUES (?, ?)', k, String(v));
if (!kv('key')) put('key', crypto.randomBytes(32).toString('hex'));
if (!kv('seeded')) {
  if (process.env.LESSON_VIDEO_URL) run('INSERT INTO lessons (title, url) VALUES (?, ?)', '1-сабақ', process.env.LESSON_VIDEO_URL);
  put('seeded', 1);
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Құпиясөз базада сақталмайды: логин мен серверлік кілттен қайта есептеледі
const ABC = 'abcdefghjkmnpqrstuvwxyz23456789';
const password = (u) => [...crypto.createHmac('sha256', kv('key')).update(`${u.login}:${u.ver}`).digest().subarray(0, 9)].map((b) => ABC[b % ABC.length]).join('');
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(String(a))), Buffer.from(sha(String(b))));

// until: 0 болса таймер жоқ
const gate = () => { const until = Number(kv('until') || 0), now = Date.now(); return { now, until, open: kv('closed') !== '1' && (!until || until > now) }; };

function addUser(shot, note) {
  let login;
  do login = 'b' + crypto.randomInt(100000, 1000000); while (one('SELECT 1 FROM users WHERE login = ?', login));
  run('INSERT INTO users (login, token, shot, note, created) VALUES (?, ?, ?, ?, ?)', login, crypto.randomBytes(24).toString('hex'), shot, note, Date.now());
  return one('SELECT * FROM users WHERE login = ?', login);
}
const give = (u) => ({ status: 'ok', token: u.token, login: u.login, password: password(u) });

function cleanShots() {
  const list = fs.readdirSync(shots).map((n) => ({ f: path.join(shots, n), t: fs.statSync(path.join(shots, n)).mtimeMs })).sort((a, b) => b.t - a.t);
  list.forEach((x, i) => { if (i >= SHOT_MAX || Date.now() - x.t > SHOT_DAYS * 86_400_000) fs.rmSync(x.f, { force: true }); });
}
setInterval(cleanShots, 3600_000).unref();

function video(url) {
  const yt = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/))([\w-]{11})/.exec(url);
  if (yt) return { kind: 'frame', src: `https://www.youtube-nocookie.com/embed/${yt[1]}?rel=0&playsinline=1` };
  const vm = /vimeo\.com\/(?:video\/)?(\d+)/.exec(url);
  if (vm) return { kind: 'frame', src: `https://player.vimeo.com/video/${vm[1]}` };
  if (/\.(mp4|webm|mov)(\?|$)/i.test(url)) return { kind: 'file', src: url };
  return url ? { kind: 'link', src: url } : { kind: 'soon' };
}

module.exports = ({ json, readRaw, limiter }) => {
  const tries = limiter(40, 10 * 60_000), logins = limiter(12, 10 * 60_000), adminFails = limiter(15, 10 * 60_000);
  const ipOf = (req) => req.headers['x-real-ip'] || req.socket.remoteAddress;
  const body = async (req, max) => { try { return JSON.parse(await readRaw(req, max)) || {}; } catch (e) { if (e.status) throw e; return {}; } };
  const sid = (req) => /(?:^|;\s*)kab=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
  const me = (req) => { const s = sid(req); return s && one('SELECT u.* FROM sessions s JOIN users u ON u.login = s.login WHERE s.id = ? AND u.blocked = 0', sha(s)); };
  const cookie = (req, res, v, age) => res.setHeader('Set-Cookie', `kab=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);

  function admin(res, b) {
    const user = () => one('SELECT * FROM users WHERE login = ?', String(b.login || ''));
    const text = (v, n) => String(v || '').trim().slice(0, n);
    let extra = {};
    if (b.do === 'start') { put('until', Date.now() + 24 * 3600_000); put('closed', 0); }
    if (b.do === 'open') { put('until', 0); put('closed', 0); }
    if (b.do === 'close') put('closed', 1);
    if (b.do === 'lesson') {
      const title = text(b.title, 120), url = text(b.url, 500);
      if (!title) return json(res, 400, { error: 'Сабақтың атын жаз' });
      if (url && !/^https:\/\/\S+$/.test(url)) return json(res, 400, { error: 'Сілтеме https:// деп басталуы керек' });
      if (b.id) run('UPDATE lessons SET title = ?, note = ?, url = ? WHERE id = ?', title, text(b.note, 3000), url, Number(b.id));
      else run('INSERT INTO lessons (title, note, url) VALUES (?, ?, ?)', title, text(b.note, 3000), url);
    }
    if (b.do === 'dellesson') run('DELETE FROM lessons WHERE id = ?', Number(b.id));
    if (b.do === 'give') extra.given = give(addUser(null, 'қолмен'));
    if (b.do === 'reset' && user()) { run('UPDATE users SET ver = ver + 1 WHERE login = ?', b.login); run('DELETE FROM sessions WHERE login = ?', b.login); extra.given = give(user()); }
    if (b.do === 'block' && user()) { run('UPDATE users SET blocked = 1 - blocked WHERE login = ?', b.login); run('DELETE FROM sessions WHERE login = ?', b.login); }
    if (b.do === 'shot') { const f = path.join(shots, `${user()?.login}.jpg`); return json(res, 200, { img: user() && fs.existsSync(f) ? 'data:image/jpeg;base64,' + fs.readFileSync(f, 'base64') : null }); }
    json(res, 200, { ...gate(), ...extra, total: one('SELECT COUNT(*) n FROM users').n, today: one('SELECT COUNT(*) n FROM users WHERE created > ?', Date.now() - 86_400_000).n, entered: one('SELECT COUNT(DISTINCT login) n FROM sessions').n,
      lessons: all('SELECT * FROM lessons ORDER BY id'), users: all('SELECT login, blocked, note, created, shot IS NOT NULL AS shot FROM users ORDER BY created DESC LIMIT 100') });
  }

  // true қайтарса, сұраныс өңделді
  return async function route(req, res, p) {
    const get = req.method === 'GET', post = req.method === 'POST';
    if (get && p === '/api/tegin') return json(res, 200, { ...gate(), lessons: all('SELECT title, url FROM lessons ORDER BY id').map((l) => ({ title: l.title, ready: !!l.url })) }), true;
    if (post && p === '/api/tegin/mine') {
      const u = one('SELECT * FROM users WHERE token = ? AND blocked = 0', String((await body(req, 2048)).t || ''));
      return json(res, 200, u ? give(u) : { status: 'none' }), true;
    }
    if (post && p === '/api/tegin') {
      if (!tries(ipOf(req))) return json(res, 429, { error: 'Тым жиі жібердің. 10 минуттан кейін қайтала.' }), true;
      const b = await body(req, 700 * 1024);
      if (!gate().open) return json(res, 200, { status: 'shut' }), true;
      const r = check(b.ocr);
      if (!r.ok) return json(res, 200, { status: 'no', why: r.why }), true;
      const img = Buffer.from(String(b.img || ''), 'base64');
      if (img.length < 2000 || img[0] !== 0xff || img[1] !== 0xd8) return json(res, 200, { status: 'no', why: 'Скрин жүктелмеді. Қайта таңдап көр.' }), true;
      const h = sha(img);
      if (one('SELECT 1 FROM users WHERE shot = ?', h)) return json(res, 200, { status: 'exists' }), true;
      const u = addUser(h, null);
      try { fs.writeFileSync(path.join(shots, `${u.login}.jpg`), img); } catch (e) { console.error('скрин сақталмады', e.message); }
      console.log('тегін доступ', u.login);
      return json(res, 201, give(u)), true;
    }
    if (post && p === '/api/kabinet/login') {
      const b = await body(req, 2048), login = String(b.login || '').trim().toLowerCase();
      if (!logins(ipOf(req) + login) || !tries('l' + ipOf(req))) return json(res, 429, { error: 'Тым көп қате болды. 10 минуттан кейін қайтала.' }), true;
      const u = one('SELECT * FROM users WHERE login = ? AND blocked = 0', login);
      if (!u || !same(password(u), String(b.password || '').trim().toLowerCase())) return json(res, 401, { error: 'Логин не құпиясөз қате' }), true;
      const s = crypto.randomBytes(32).toString('hex');
      if (sid(req)) run('DELETE FROM sessions WHERE id = ?', sha(sid(req)));
      run('INSERT INTO sessions VALUES (?, ?, ?)', sha(s), login, Date.now());
      run('DELETE FROM sessions WHERE login = ? AND id NOT IN (SELECT id FROM sessions WHERE login = ? ORDER BY seen DESC, rowid DESC LIMIT ?)', login, login, DEVICES);
      cookie(req, res, s, 365 * 86_400);
      return json(res, 200, { ok: true }), true;
    }
    if (post && p === '/api/kabinet/logout') { if (sid(req)) run('DELETE FROM sessions WHERE id = ?', sha(sid(req))); cookie(req, res, '', 0); return json(res, 200, { ok: true }), true; }
    if (get && p === '/api/kabinet') {
      const u = me(req);
      if (!u) return json(res, 401, { error: 'login' }), true;
      run('UPDATE sessions SET seen = ? WHERE id = ?', Date.now(), sha(sid(req)));
      return json(res, 200, { login: u.login, lessons: all('SELECT * FROM lessons ORDER BY id').map((l) => ({ id: l.id, title: l.title, note: l.note, ...video(l.url) })) }), true;
    }
    if (post && p === '/api/basqaru') {
      const b = await body(req, 16 * 1024), key = process.env.ADMIN_KEY;
      if (!key || !same(key, b.key || '')) return json(res, adminFails(ipOf(req)) ? 401 : 429, { error: 'Кілт қате' }), true;
      return admin(res, b), true;
    }
    return false;
  };
};
module.exports.close = () => db.close();
