// Скриндегі мәтінді тексереді. Браузер де, сервер де осы бір файлды қолданады.
(function (root) {
  const HANDLE = 'bakhytzhan.ketti';
  const LOOK = { а: 'a', в: 'b', е: 'e', к: 'k', н: 'h', т: 't', у: 'y', х: 'x', р: 'p', с: 'c', о: 'o', і: 'i', г: 'r', п: 'n' };
  const plain = (s) => s.toLowerCase().replace(/[а-яіё]/g, (c) => LOOK[c] || c).replace(/[^a-z0-9]/g, '');
  // Аттың мәтін ішіндегі ең жақын нұсқасы неше әріпке өзгеше
  function near(text, word) {
    let row = Array.from({ length: word.length + 1 }, (_, i) => i), best = word.length;
    for (const ch of text) {
      const next = [0];
      for (let i = 1; i <= word.length; i++) next[i] = Math.min(row[i] + 1, next[i - 1] + 1, row[i - 1] + (word[i - 1] === ch ? 0 : 1));
      row = next;
      if (row[word.length] < best) best = row[word.length];
    }
    return best;
  }
  function check(raw) {
    const t = String(raw || '').slice(0, 6000).toLowerCase();
    const n = (re) => (t.match(re) || []).length;
    if (t.replace(/\s/g, '').length < 12) return { ok: false, why: 'Скриннен жазу оқи алмадым. Профилімді толық, анық қылып қайта скрин жаса.' };
    if (near(plain(t), plain(HANDLE)) > 3) return { ok: false, why: `Скринде @${HANDLE} аты көрінбей тұр. Профилімнің жоғарғы жағы толық түссін.` };
    if (/редактировать|edit profile/.test(t)) return { ok: false, why: 'Бұл өз профилің сияқты. Маған жазылып, менің профилімнің скринін сал.' };
    const ru = /(^|[^а-яё])[вb](ы|bl|b1|ь[il1|і])\s*подписан/.test(t) || n(/подписки/g) >= 2;
    const en = n(/\bfollowing\b/g) >= 2 || (n(/\bfollowing\b/g) === 1 && /\bmessage\b/.test(t) && !/\bfollow\b/.test(t));
    const kk = /жазыл(ған|ды)/.test(t);
    if (ru || en || kk) return { ok: true };
    return { ok: false, why: 'Жазылғаның көрінбей тұр. «Подписаться» батырмасын басып, ол «Вы подписаны» болып өзгерген соң скрин жаса.' };
  }
  if (typeof module === 'object') module.exports = { check, HANDLE }; else root.gateCheck = check;
})(this);
