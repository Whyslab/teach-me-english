// «Нажми на слово — услышишь»: слово в предложении тренировки (пример на
// карточке, фраза «На слух») звучит, а перевод появляется внизу.
// Своё слово — перевод из словаря сразу; чужое — тот же поиск, что в «Чтении»
// (/api/word/suggest: словарь Ordbøkene, переводчик, ИИ).
import { state } from './store.js';
import { ownWord, tapLine } from './reading-core.js';
import { displayWord } from './norsk.js';
import { speak, showToast } from './ui.js';
import { clientLog, isNetworkError } from './log.js';

const cache = new Map();   // слово → перевод (или '' — не нашёл), на время сессии
let last = 0;

async function lookup(token) {
    const key = token.toLowerCase();
    if (cache.has(key)) return cache.get(key);
    const res = await fetch('/api/word/suggest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ word: key }),
        signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`сервер ответил ${res.status}`);
    const d = await res.json();
    const out = d.translate ? { original: displayWord(d), translate: d.translate } : null;
    cache.set(key, out);
    return out;
}

async function tapWord(el) {
    const token = el.dataset.t;
    if (!token) return;
    // Фокус не оставляем на слове: Enter и пробел в тренировке — «дальше» и «звук».
    el.blur();
    document.querySelectorAll('.tw.on').forEach(b => b.classList.remove('on'));
    el.classList.add('on');
    if (!state.settings.muted) speak(token);
    const my = ++last;   // до своей ветки: поздний ответ сети не перекроет новый тап
    const own = ownWord(token, state.words);
    if (own) { showToast(tapLine(token, { original: displayWord(own), translate: own.translate }), 'info', 4000); return; }
    try {
        const found = await lookup(token);
        if (my === last) showToast(tapLine(token, found), 'info', 4000);
    } catch (err) {
        if (isNetworkError(err)) clientLog.warn('tapword.offline', err);
        else clientLog.warn('tapword.lookup_failed', err, { ctx: { word: token } });
        if (my === last) showToast(`${token} — перевод сейчас недоступен`, 'info', 4000);
    }
}

export const tapActions = {
    'tap-word'(el) { tapWord(el); },
};
